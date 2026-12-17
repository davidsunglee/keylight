// A native reviewer: its harness in a Rex pane below the caller, able to
// write only in a private directory of its launch. Its own hooks capture the
// findings it writes there at the moment a top-level write lands, and the
// round finishes once a top-level turn ends after that write with no
// background work left. A sub-agent's write, an earlier request's file or a
// later overwrite cannot supply the result. A supervisor's tells reach it in
// the prompts it is given, or from its hooks during a turn, and it
// acknowledges one by writing a file there too.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { findingsFileName, type Review, type ReviewerObservation, tellBlocks } from "./contracts";
import { digest } from "./findings-format";
import {
  type NativeHarness,
  readTopLevelHook,
  type TellCarrier,
  TOP_LEVEL_HOOK_EVENTS,
  type TopLevelHookKind,
  tellCarrier,
} from "./harness";
import { reviewPaths } from "./review-paths";

type Env = Record<string, string | undefined>;

/** Names what a reviewer launch's hooks need, in the variable the hook entry reads. */
export const HOOK_TARGET_VAR = "KEYLIGHT_REVIEWER_HOOK";

/** Where a launch's hooks deliver what they observe: a local file, or a command that takes each on standard input. */
export type HookDestination = { file: string } | { command: string[]; context: Record<string, unknown> };

export interface HookTarget {
  harness: NativeHarness;
  launchId: string;
  /** The launch's private directory, the only place its reviewer writes. */
  writable: string;
  /** Where a verified submission's bytes are kept, out of the reviewer's reach. */
  captures: string;
  destination: HookDestination;
}

/** Where a host keeps a review's observations, and reads them back. */
export interface ReviewObservations {
  destination(review: Review): HookDestination;
  read(review: Review): ReviewerObservation[];
  /** Records what the session saw that no hook reported, such as a turn Claude Code was interrupted in. */
  record(review: Review, observation: ReviewerObservation): void;
}

const eventsFile = (review: Review) => join(reviewPaths(review).dir, "events.jsonl");

function parseObservations(log: string): ReviewerObservation[] {
  return log.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line) as ReviewerObservation | null;
      return typeof value?.event === "string" && typeof value.launch === "string" ? [value] : [];
    } catch {
      return [];
    }
  });
}

/** A standalone review's observations, in a file beside its rounds. */
export const localObservations: ReviewObservations = {
  destination: (review) => ({ file: eventsFile(review) }),
  read: (review) => (existsSync(eventsFile(review)) ? parseObservations(readFileSync(eventsFile(review), "utf8")) : []),
  record: (review, observation) => deliver({ file: eventsFile(review) }, [observation]),
};

const inside = (parent: string, path: string) => {
  const from = relative(parent, path);
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
};

/**
 * The launch's private directory, made empty, outside the checkout and the
 * review's folder. Real paths throughout: the sandboxes compare them so.
 */
export function openWritable(launchId: string, outside: string[]): string | undefined {
  for (const candidate of [tmpdir(), homedir()]) {
    const parent = realpathSync(candidate);
    if (outside.some((path) => existsSync(path) && inside(realpathSync(path), parent))) continue;
    const path = join(parent, `keylight-review-${launchId}`);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path, { mode: 0o700 });
    return path;
  }
}

export const writablePath = (launchId: string, candidates = [tmpdir(), homedir()]) =>
  candidates.map((candidate) => join(realpathSync(candidate), `keylight-review-${launchId}`));

/** Removes the launch's private directory, wherever it was opened. */
export function retireWritable(launchId: string) {
  for (const path of writablePath(launchId)) rmSync(path, { recursive: true, force: true });
}

export const capturesOf = (review: Review, launchId: string) => join(reviewPaths(review).dir, ".native", launchId);

const findingsPath = (writable: string, request: string) => join(writable, findingsFileName(request));

/**
 * The private Codex home of a review: the person's sign-in linked in, so a
 * refresh reaches their own file, and a configuration that trusts the
 * checkout and carries nothing else of theirs. Kept while the review is open,
 * since its rounds resume the conversation from it.
 */
export function codexHome(review: Review, env: Env): string {
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const id = createHash("sha256").update(reviewPaths(review).dir).digest("hex").slice(0, 16);
  return join(state, "keylight-review", "codex-homes", id);
}

export function openCodexHome(review: Review, checkout: string, env: Env): string {
  const home = codexHome(review, env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const auth = join(home, "auth.json");
  if (!lstatSync(auth, { throwIfNoEntry: false }))
    symlinkSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "auth.json"), auth);
  writeFileSync(
    join(home, "config.toml"),
    `[projects.${JSON.stringify(realpathSync(checkout))}]\ntrust_level = "trusted"\n`,
  );
  return home;
}

/** Everything a closed review's native reviewer left: its Codex home and its captured submissions. */
export function retireNativeReview(review: Review, env: Env) {
  rmSync(codexHome(review, env), { recursive: true, force: true });
  rmSync(join(reviewPaths(review).dir, ".native"), { recursive: true, force: true });
}

/** The hook command for `kind`, run by the harness with its payload on standard input. */
function hookCommand(kind: TopLevelHookKind): string {
  const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
  return [process.execPath, join(import.meta.dir, "review-hook.ts"), kind].map(quote).join(" ");
}

/** Each hook the harness fires for the reviewer, by its event name. */
export const nativeHooks = (harness: NativeHarness): [event: string, command: string][] =>
  Object.entries(TOP_LEVEL_HOOK_EVENTS[harness]).map(([kind, event]) => [event, hookCommand(kind as TopLevelHookKind)]);

/** A file in the launch's private directory the reviewer's own write left, never a link, which could pass off another file as its own. */
function ownWrite(target: HookTarget, written: string, name: RegExp): { path: string; id: string } | undefined {
  const path = resolve(written);
  const id = name.exec(basename(path))?.[1];
  if (!id || dirname(path) !== target.writable) return undefined;
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ? { path, id } : undefined;
}

/** Keeps the bytes a verified top-level write left in the findings file, and names them by digest. */
function capture(target: HookTarget, written: string): { request: string; sha256: string } | undefined {
  const own = ownWrite(target, written, /^findings-([\w-]+)\.json$/);
  if (!own) return undefined;
  const bytes = readFileSync(own.path, "utf8");
  const sha256 = digest(bytes);
  mkdirSync(target.captures, { recursive: true });
  writeFileSync(join(target.captures, `${sha256}.json`), bytes);
  return { request: own.id, sha256 };
}

/** The tell attempt a prompt's last line says it carries. */
const TELL_MARK = / It carries tell attempt ([0-9a-f]{8})\.$/;

/** The file of a round's instructions for `request`, which its prompt line names. */
export const promptFileName = (request: string) => `prompt-${request}.md`;

/** The request a prompt line names by its instructions' file, as `promptLine` gives it. */
const REQUEST_MARK = /^Read .*\/prompt-([\w-]+)\.md and follow it\./;

/** What a hook of the reviewer's own agent observed, with a findings write captured, or nothing for anything else. */
export function observeHook(target: HookTarget, kind: string, payload: unknown): ReviewerObservation[] {
  if (!Object.hasOwn(TOP_LEVEL_HOOK_EVENTS[target.harness], kind)) return [];
  const hook = readTopLevelHook(target.harness, kind as TopLevelHookKind, payload);
  if (!hook) return [];
  const at = { launch: target.launchId, session: hook.session, turn: hook.turn };
  switch (hook.event) {
    case "tool-end": {
      const submitted = hook.written.map((path) => capture(target, path)).findLast(Boolean);
      const acknowledged = hook.written.flatMap(
        (path) => ownWrite(target, path, /^acknowledgement-([0-9a-f]{8})$/) ?? [],
      );
      return [
        ...acknowledged.map(({ id }) => ({ ...at, event: "acknowledgement" as const, ref: id })),
        ...(submitted ? [{ ...at, event: "submission" as const, ...submitted }] : []),
      ];
    }
    case "turn-end":
      return [{ ...at, event: hook.event, background: hook.background }];
    case "prompt": {
      const request = hook.prompt && REQUEST_MARK.exec(hook.prompt)?.[1];
      const ref = hook.prompt && TELL_MARK.exec(hook.prompt)?.[1];
      return [
        {
          ...at,
          event: hook.event,
          ...(request && { request }),
          ...(ref && { ref }),
          ...(hook.prompt && { digest: digest(hook.prompt) }),
        },
      ];
    }
    case "tool-batch":
      return [];
    default:
      return [{ ...at, event: hook.event }];
  }
}

/** Where a hook may pass the person's tells into its launch's turn, with the directory the reviewer acknowledges them in. */
export type SteeringPoint = TellCarrier & { launch: string; writable: string };

/** The point in the reviewer's own turn where its hook can carry tells, when it can. */
export function steeringPoint(target: HookTarget, kind: string, payload: unknown): SteeringPoint | undefined {
  const carrier = tellCarrier(target.harness, kind, payload);
  return carrier && { ...carrier, launch: target.launchId, writable: target.writable };
}

/**
 * Delivers a hook's observations to the launch's destination, and returns
 * what a command destination answered for the hook to print: the tells it
 * passed into the turn at `point`.
 */
export function deliver(
  destination: HookDestination,
  observations: ReviewerObservation[],
  point?: SteeringPoint,
): string | undefined {
  if ("file" in destination) {
    if (!observations.length) return;
    mkdirSync(dirname(destination.file), { recursive: true });
    const at = new Date().toISOString();
    appendFileSync(destination.file, observations.map((each) => `${JSON.stringify({ at, ...each })}\n`).join(""));
    return;
  }
  if (!observations.length && !point) return;
  const answered = Bun.spawnSync(destination.command, {
    stdin: Buffer.from(JSON.stringify({ ...destination.context, observations, ...(point && { point }) })),
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = answered.exitCode === 0 ? answered.stdout.toString().trim() : "";
  return output || undefined;
}

export type NativeProgress =
  | { submitted: { sha256: string }; conversation: string }
  /** `missed` counts the turns that ended, with nothing left running, after the request's prompt arrived and without its findings. */
  | { waiting: string; conversation?: string; missed: number };

/** The submission that counts so far, and the turn whose end can finish it. */
interface SubmissionLink {
  sha256: string;
  turn: string;
  /** The turn ended with background work, which the next turn picks up. */
  continued: boolean;
  broken: boolean;
}

/** The link after one more observation of the session, or "finished" once a linked turn ends with nothing left running. */
function followLink(link: SubmissionLink, observation: ReviewerObservation): SubmissionLink | "finished" {
  if (link.broken) return link;
  let current = link;
  if (observation.turn !== link.turn) {
    if (!link.continued) return { ...link, broken: true };
    current = { ...link, turn: observation.turn, continued: false };
  }
  if (observation.event === "interrupt") return { ...current, broken: true };
  if (observation.event !== "turn-end") return current;
  return observation.background === 0 ? "finished" : { ...current, continued: true };
}

/**
 * Where the launch's work on `request` stands. The session is the one the
 * launch was given, or, for a new Codex conversation, the first its own agent
 * reported. The last top-level submission for the request counts once its
 * turn ends with nothing left running, or once a later turn ends so, when
 * each turn before it ended with background work that the next one picked
 * up. Claude Code reports no interrupt: a turn that begins while the
 * submission's turn has not ended breaks the link just as Codex's does.
 * Every other turn that ends with nothing running, once the request's own
 * prompt has arrived, is missed, whoever started it.
 */
export function nativeProgress(
  observations: ReviewerObservation[],
  { launchId, request, conversation }: { launchId: string; request: string; conversation?: string },
): NativeProgress {
  const session = conversation ?? observations.find((observation) => observation.launch === launchId)?.session;
  let link: SubmissionLink | undefined;
  const ours = observations.filter((observation) => observation.launch === launchId && observation.session === session);
  for (const observation of ours) {
    if (observation.event === "submission" && observation.request === request)
      link = { sha256: observation.sha256, turn: observation.turn, continued: false, broken: false };
    else if (link) {
      const next = followLink(link, observation);
      if (next === "finished") return { submitted: { sha256: link.sha256 }, conversation: session! };
      link = next;
    }
  }
  const waiting = link?.broken
    ? "The reviewer's turn was interrupted after it wrote its findings. Ask it in its pane to write them again."
    : "The reviewer is working in its pane.";
  return { waiting, ...(session && { conversation: session }), missed: missedTurns(ours, request) };
}

/** The turns that ended with nothing running once the request's own prompt arrived. */
function missedTurns(ours: ReviewerObservation[], request: string): number {
  const told = ours.findIndex((observation) => observation.event === "prompt" && observation.request === request);
  if (told === -1) return 0;
  return ours.slice(told).filter((observation) => observation.event === "turn-end" && observation.background === 0)
    .length;
}

/** The bytes a submission captured, when they still match its digest. */
export function capturedFindings(review: Review, launchId: string, sha256: string): string | undefined {
  const path = join(capturesOf(review, launchId), `${sha256}.json`);
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path, "utf8");
  return digest(bytes) === sha256 ? bytes : undefined;
}

/** What the reviewer is told about submitting, after the round's own instructions. */
export function submissionInstructions(writable: string, request: string, schema: string): string {
  return [
    `When you have your findings, write them as one JSON document matching the schema in ${schema} to ${findingsPath(writable, request)}, in a single write with your file-writing tool, then end your turn.`,
    `Write nothing anywhere else. ${writable} is the only place you can write, and only your own write there counts, not a sub-agent's.`,
  ].join("\n");
}

/** What a reviewer whose turn ended without its findings for `request` is told, once: the one way a write counts. */
export function submissionReminder(writable: string, request: string): string {
  return `Your findings for this round were not submitted: only a write with your file-writing tool counts, not one made by a shell command. Write your complete findings as one JSON document to ${findingsPath(writable, request)}, in a single write with your file-writing tool, then end your turn.`;
}

/** The one line a prompt file is given by, naming the tell attempt it carries, if any. */
export function promptLine(file: string, review: Review, ref?: string): string {
  const line = `Read ${file} and follow it. It is round ${review.current.round} of review ${review.reviewNumber}.`;
  return ref ? `${line} It carries tell attempt ${ref}.` : line;
}

/** The person's words in a prompt, each exactly as accepted. */
export function steeringWords(ref: string, words: string[], revised: boolean): string {
  const them = words.length === 1 ? "it" : "them";
  const intro = revised
    ? `The person sent ${words.length === 1 ? "an instruction" : `${words.length} instructions`} for this round of the review. Follow ${them} as the person's own words, given exactly between the tell lines below, then answer the round again: your earlier findings for it no longer count.`
    : `The person sent ${words.length === 1 ? "an instruction" : `${words.length} instructions`} for this round. Follow ${them} as the person's own words, given exactly between the tell lines below.`;
  return [intro, ...tellBlocks(ref, words)].join("\n\n");
}

/** What a reviewer asked to answer its round again, with no new words, is told. */
export const REANSWER =
  "Answer this round again. Your earlier findings for it no longer count, so write your complete findings for it once more.";
