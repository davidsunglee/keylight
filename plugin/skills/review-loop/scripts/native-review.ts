// A native reviewer: its harness in a Rex pane below the caller, able to
// write only in a private directory of its launch. Its own hooks capture the
// findings it writes there at the moment a top-level write lands, and the
// round finishes once a top-level turn ends after that write with no
// background work left. A sub-agent's write, an earlier request's file or a
// later overwrite cannot supply the result.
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
import type { Review, ReviewerObservation } from "./contracts";
import { digest } from "./findings-format";
import { type NativeHarness, readTopLevelHook, TOP_LEVEL_HOOK_EVENTS, type TopLevelHookKind } from "./harness";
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

const findingsName = (request: string) => `findings-${request}.json`;

const findingsPath = (writable: string, request: string) => join(writable, findingsName(request));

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

/** Keeps the bytes a verified top-level write left in the findings file, and names them by digest. */
function capture(target: HookTarget, written: string): { request: string; sha256: string } | undefined {
  const path = resolve(written);
  const request = /^findings-([\w-]+)\.json$/.exec(basename(path))?.[1];
  if (!request || dirname(path) !== target.writable) return undefined;
  // A link could pass off another file's bytes as the reviewer's own.
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  const bytes = readFileSync(path, "utf8");
  const sha256 = digest(bytes);
  mkdirSync(target.captures, { recursive: true });
  writeFileSync(join(target.captures, `${sha256}.json`), bytes);
  return { request, sha256 };
}

/** What a hook of the reviewer's own agent observed, with a findings write captured, or undefined for anything else. */
export function observeHook(target: HookTarget, kind: string, payload: unknown): ReviewerObservation | undefined {
  if (!Object.hasOwn(TOP_LEVEL_HOOK_EVENTS[target.harness], kind)) return undefined;
  const hook = readTopLevelHook(target.harness, kind as TopLevelHookKind, payload);
  if (!hook) return undefined;
  const at = { launch: target.launchId, session: hook.session, turn: hook.turn };
  if (hook.event === "tool-end") {
    const submitted = hook.written.map((path) => capture(target, path)).findLast(Boolean);
    return submitted && { ...at, event: "submission", ...submitted };
  }
  if (hook.event === "turn-end") return { ...at, event: hook.event, background: hook.background };
  return { ...at, event: hook.event };
}

/** Delivers an observation to the launch's destination. */
export function deliver(destination: HookDestination, observation: ReviewerObservation) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...observation });
  if ("file" in destination) {
    mkdirSync(dirname(destination.file), { recursive: true });
    appendFileSync(destination.file, `${line}\n`);
    return;
  }
  Bun.spawnSync(destination.command, {
    stdin: Buffer.from(JSON.stringify({ ...destination.context, observation })),
    stdout: "ignore",
    stderr: "ignore",
  });
}

export type NativeProgress =
  | { submitted: { sha256: string }; conversation: string }
  | { waiting: string; conversation?: string };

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
  return { waiting, ...(session && { conversation: session }) };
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
