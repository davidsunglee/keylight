// Native reviewers: a round asked for from a Rex pane opens its reviewer in a
// pane below, run by the fake Rex (cli/test/fakes/rex.ts) and answered by the
// scripted native reviewer (cli/test/fakes/native-reviewer.ts) in temporary
// repositories. The rules and the reviewer session run in this process, as the
// round command runs them; one case runs the command from a copied skill.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { QueryAct, Split, SplitAct } from "../cli/test/fakes/rex";
import { published, readLines, reviewRepo } from "../cli/test/review-fixture";
import { scopedEnv, tempDir } from "../cli/test/support";
import { headlessPolicy, nativeCodexArgs } from "../plugin/skills/review-loop/scripts/codex-review-policy";
import type {
  Review,
  ReviewerObservation,
  ReviewerSettings,
  Steering,
} from "../plugin/skills/review-loop/scripts/contracts";
import { driveRound, type RoundOutcome } from "../plugin/skills/review-loop/scripts/drive-round";
import { digest, readFindings } from "../plugin/skills/review-loop/scripts/findings-format";
import { reviewLifecycle } from "../plugin/skills/review-loop/scripts/lifecycle";
import {
  deliver,
  type HookTarget,
  nativeProgress,
  observeHook,
  type ReviewObservations,
  writablePath,
} from "../plugin/skills/review-loop/scripts/native-review";
import { reviewPaths } from "../plugin/skills/review-loop/scripts/review-paths";
import { resolveBase, reviewerSession } from "../plugin/skills/review-loop/scripts/reviewer-session";
import { standaloneStore } from "../plugin/skills/review-loop/scripts/standalone-store";

const SKILL = join(import.meta.dir, "..", "plugin", "skills", "review-loop");
const FAKES = join(import.meta.dir, "..", "cli", "test", "fakes");
const CLAUDE: ReviewerSettings = { harness: "claude", model: "sonnet", effort: "medium" };
const CODEX: ReviewerSettings = { harness: "codex", model: "gpt-6.1-terra", effort: "medium" };
const CALLER = "block:caller";

interface NativeLaunch {
  program: string;
  argv: string[];
  env: Record<string, string>;
}

/**
 * A repository with one change to review, scripted reviewers first on its
 * PATH, and a fake Rex first on this process's: a pane's program starts from
 * this process's environment, as a Rex pane starts from the login one.
 */
function nativeFixture() {
  const repo = reviewRepo();
  const { at } = repo;
  const rexBin = at("rex-bin");
  mkdirSync(rexBin);
  writeFileSync(join(rexBin, "rex"), `#!/bin/sh\nexec bun "${FAKES}/rex.ts" "$@"\n`, { mode: 0o755 });
  mkdirSync(at("tmp"));
  const scoped = scopedEnv({
    // A launch's private directory goes under the temporary folder, which the fixture removes.
    TMPDIR: at("tmp"),
    PATH: `${rexBin}:${process.env.PATH}`,
    FAKE_REX_DIR: at("rex"),
    FAKE_REVIEWER_DIR: repo.fake,
    REX_BLOCK: undefined,
    REX_SESSION: undefined,
  });
  return {
    ...repo,
    launches: () => readLines<NativeLaunch>(join(repo.fake, "launches.jsonl")),
    rounds: () => readLines<{ program: string; line: string }>(join(repo.fake, "rounds.jsonl")),
    splits: () => readLines<Split>(at("rex", "splits.jsonl")),
    closed: () => (existsSync(at("rex", "closed")) ? readFileSync(at("rex", "closed"), "utf8").trim().split("\n") : []),
    [Symbol.dispose]() {
      for (const pid of existsSync(at("rex", "hosts")) ? readFileSync(at("rex", "hosts"), "utf8").split("\n") : [])
        try {
          if (pid) process.kill(Number(pid), "SIGTERM");
        } catch {
          // Already gone.
        }
      scoped[Symbol.dispose]();
      repo.root[Symbol.dispose]();
    },
  };
}

type Fixture = ReturnType<typeof nativeFixture>;

/** What the fake Rex does at each split and each liveness query, in order. */
function rexPlan(fx: Fixture, plan: { split?: SplitAct[]; query?: QueryAct[] }) {
  mkdirSync(fx.at("rex"), { recursive: true });
  writeFileSync(fx.at("rex", "plan.json"), JSON.stringify(plan));
}

/** Requests round `round` and drives it from `pane` until it is published or stops, as the round command does. */
async function nativeRound(
  fx: Fixture,
  prompt: string,
  round: number,
  reviewer: ReviewerSettings,
  /** Null for a caller outside Rex. */
  pane: string | null = CALLER,
  steering?: Steering,
  /** Told each waiting outcome as the driver returns it. */
  heard?: (waiting: string) => void,
): Promise<RoundOutcome | { refused: string }> {
  const store = standaloneStore(dirname(prompt));
  const lifecycle = reviewLifecycle(store);
  const decision = lifecycle.requestRound({
    reviewNumber: 1,
    boundary: "phase-1",
    prompt,
    round,
    requestId: crypto.randomUUID(),
    reviewer,
    explicit: {},
    base: resolveBase(fx.checkout, prompt, fx.env),
  });
  if ("refused" in decision) return decision;
  const session = reviewerSession(fx.checkout, fx.env, { pane: pane ?? undefined });
  for (let pass = 0; pass < 400; pass++) {
    const outcome = await driveRound(store.read()["phase-1"]!, { lifecycle, session, owner: process.pid, steering });
    if (!("waiting" in outcome)) return outcome;
    heard?.(outcome.waiting);
    await Bun.sleep(50);
  }
  throw new Error("the round never finished");
}

const reviewOf = (prompt: string): Review => standaloneStore(dirname(prompt)).read()["phase-1"]!;

/**
 * Runs round 1 with Rex going down once the driver has seen the pane run, the
 * reviewer answering only then, and returns the review's prompt.
 */
async function roundRexCannotClose(fx: Fixture) {
  rexPlan(fx, { query: [{ run: `touch '${fx.at("rex", "down")}' '${join(fx.fake, "cues", "answer")}'` }] });
  const prompt = fx.prompt("01-review-prompt-phase-1.md");
  expect(await nativeRound(fx, prompt, 1, CLAUDE)).toMatchObject({
    problem: expect.stringContaining("Rex could not close the reviewer's pane"),
  });
  return prompt;
}

const settingsOf = (launch: NativeLaunch) =>
  JSON.parse(launch.argv[launch.argv.indexOf("--settings") + 1]!) as {
    permissions: { allow: string[]; additionalDirectories: string[] };
    hooks: Record<string, unknown>;
  };

describe("a native reviewer", () => {
  test("a kept pane whose private directory vanished before reuse receives no prompt", async () => {
    using fx = nativeFixture();
    const session = reviewerSession(fx.checkout, fx.env, { pane: CALLER });
    const review: Review = {
      reviewNumber: 1,
      boundary: "phase-1",
      base: "main",
      reviewer: CLAUDE,
      prompt: fx.prompt("01-review-prompt-phase-1.md"),
      current: { round: 2, requestId: "R2" },
    };
    const result = await session.start(review, { launchId: crypto.randomUUID(), reuse: "block:gone" });
    expect(result).toMatchObject({ problem: expect.stringContaining("private directory or pane is gone") });
    expect(fx.rounds()).toEqual([]);
  });

  test("Claude Code opens below the caller, keeps its pane through remediation and closes it on clean", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ verdict: "findings" }, { verdict: "clean" }] });
    Object.assign(fx.env, { CLAUDE_CODE_SESSION_ID: "caller", KEYLIGHT_STEP: "implement-outline" });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const first = published(await nativeRound(fx, prompt, 1, CLAUDE));
    expect(readFindings(readFileSync(first, "utf8"))).toMatchObject({ findings: { verdict: "findings" } });

    const [split] = fx.splits();
    expect(split).toMatchObject({ anchor: CALLER, side: "below", focus: "false", cwd: fx.checkout });
    const [launch] = fx.launches() as [NativeLaunch];
    const { argv } = launch;
    expect(argv).not.toContain("-p");
    expect(argv).toEqual(
      expect.arrayContaining(["--restricted", "--strict-mcp-config", "--permission-mode", "dontAsk"]),
    );
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Glob,Grep,Agent,Bash,Write");
    const review = reviewOf(prompt);
    const [writable] = writablePath(review.pane!.launchId).filter(existsSync);
    expect(settingsOf(launch).permissions.allow).toEqual([`Edit(/${writable}/**)`]);
    expect(Object.keys(settingsOf(launch).hooks).sort()).toEqual([
      "PostToolBatch",
      "PostToolUse",
      "Stop",
      "UserPromptSubmit",
    ]);
    expect(argv[argv.indexOf("--session-id") + 1]).toBe(review.conversation!);
    expect(Object.keys(launch.env)).not.toContainAnyValues(["CLAUDE_CODE_SESSION_ID", "KEYLIGHT_STEP", "REX_BLOCK"]);

    fx.commit("sample.txt", "upper bound: 11\nrequired: 11\n", "raise the bound");
    const second = published(await nativeRound(fx, prompt, 2, CLAUDE));
    expect(readFindings(readFileSync(second, "utf8"))).toMatchObject({ findings: { verdict: "clean" } });
    expect(fx.launches()).toHaveLength(1);
    expect(fx.rounds().map(({ line }) => line)).toEqual([
      expect.stringContaining("round 1 of review 1"),
      expect.stringContaining("round 2 of review 1"),
    ]);
    expect(fx.closed()).toEqual([split!.pane!]);
    expect(writablePath(review.pane!.launchId).some(existsSync)).toBe(false);
    expect(reviewOf(prompt).pane).toBeUndefined();
  }, 30000);

  test("Codex runs in the review's own home with its policy verified, and takes the next round as a queued message", async () => {
    using fx = nativeFixture();
    fx.plan({
      codex: [{ verdict: "findings" }, { verdict: "clean" }],
      inheritedHooks: ["/project/.codex/hooks.json:stop:0:0"],
    });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    published(await nativeRound(fx, prompt, 1, CODEX));
    const review = reviewOf(prompt);
    const [launch] = fx.launches() as [NativeLaunch];
    const home = launch.env.CODEX_HOME!;
    expect(home.startsWith(join(fx.env.XDG_STATE_HOME!, "keylight-review", "codex-homes"))).toBe(true);
    expect(readlinkSync(join(home, "auth.json"))).toBe(join(fx.env.CODEX_HOME!, "auth.json"));
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain('trust_level = "trusted"');
    const args = launch.argv.join(" ");
    const profile = `kl-review-${review.pane!.launchId}`;
    expect(args).toContain(`default_permissions="${profile}"`);
    expect(args).toContain(`permissions.${profile}={filesystem={":root"="read",`);
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain("notify=[]");
    expect(args).toContain('hooks.state={"/project/.codex/hooks.json:stop:0:0"={enabled=false}}');
    expect(args).toContain("--dangerously-bypass-hook-trust");
    expect(args).toMatch(/hooks\.Interrupt=\[\{hooks=\[\{type="command",command="[^"]+",timeout=3\}\]\}\]/);
    expect(args).toMatch(/hooks\.Stop=\[\{hooks=\[\{type="command",command="[^"]+",timeout=30\}\]\}\]/);

    fx.commit("sample.txt", "upper bound: 11\nrequired: 11\n", "raise the bound");
    published(await nativeRound(fx, prompt, 2, CODEX));
    expect(fx.launches()).toHaveLength(1);
    expect(fx.rounds()).toHaveLength(2);
    expect(existsSync(home)).toBe(false);
  }, 30000);

  test("a kept reviewer the person is talking to takes the next round only once its turn ends", async () => {
    using fx = nativeFixture();
    fx.plan({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    published(await nativeRound(fx, prompt, 1, CODEX));
    const { pane, conversation } = reviewOf(prompt);
    const events = join(reviewPaths(reviewOf(prompt)).dir, "events.jsonl");
    const personal = { launch: pane!.launchId, session: conversation!, turn: "person" };
    const observe = (observation: ReviewerObservation) =>
      writeFileSync(events, `${JSON.stringify({ at: new Date().toISOString(), ...observation })}\n`, { flag: "a" });
    observe({ ...personal, event: "prompt" });

    fx.commit("sample.txt", "upper bound: 11\nrequired: 11\n", "raise the bound");
    const store = standaloneStore(dirname(prompt));
    const lifecycle = reviewLifecycle(store);
    expect(
      lifecycle.requestRound({
        reviewNumber: 1,
        boundary: "phase-1",
        prompt,
        round: 2,
        requestId: crypto.randomUUID(),
        reviewer: CODEX,
        explicit: {},
        base: resolveBase(fx.checkout, prompt, fx.env),
      }),
    ).toMatchObject({ review: expect.anything() });
    const session = reviewerSession(fx.checkout, fx.env, { pane: CALLER });
    const pass = () => driveRound(reviewOf(prompt), { lifecycle, session, owner: process.pid });
    expect(await pass()).toEqual({ waiting: expect.stringContaining("is busy") });
    expect(fx.rounds()).toHaveLength(1);
    expect(reviewOf(prompt).current.launch).toBeUndefined();

    observe({ ...personal, event: "turn-end", background: 0 });
    for (let tries = 0; tries < 200; tries++) {
      const outcome = await pass();
      if (!("waiting" in outcome)) {
        published(outcome);
        break;
      }
      await Bun.sleep(50);
    }
    expect(fx.rounds()).toHaveLength(2);
    expect(fx.launches()).toHaveLength(1);
  }, 30000);

  test("only the reviewer's own write counts, captured as it landed, once its final turn ends", async () => {
    using fx = nativeFixture();
    fx.plan({
      claude: [{ verdict: "findings", child: '{"verdict":"clean"}', overwrite: "not findings", background: true }],
    });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const path = published(await nativeRound(fx, prompt, 1, CLAUDE));
    expect(readFindings(readFileSync(path, "utf8"))).toMatchObject({ findings: { verdict: "findings" } });
  }, 30000);

  test("an interrupted turn, a stale request and another session leave the round open", () => {
    const launch = { launchId: "L", request: "R2", conversation: "S" };
    const at = { launch: "L", session: "S", turn: "T" };
    const wrote = { ...at, event: "submission" as const, request: "R2", sha256: "x" };
    const ended = { ...at, event: "turn-end" as const, background: 0 };
    expect(nativeProgress([wrote, ended], launch)).toMatchObject({ submitted: { sha256: "x" } });
    expect(nativeProgress([{ ...wrote, request: "R1" }, ended], launch)).toMatchObject({ waiting: expect.any(String) });
    expect(nativeProgress([{ ...wrote, launch: "old" }, ended], launch)).toMatchObject({ waiting: expect.any(String) });
    expect(nativeProgress([{ ...wrote, session: "other" }, ended], launch)).toMatchObject({
      waiting: expect.any(String),
    });
    expect(nativeProgress([wrote, { ...ended, background: 1 }], launch)).toMatchObject({ waiting: expect.any(String) });
    expect(nativeProgress([wrote, { ...at, event: "interrupt" }, ended], launch)).toMatchObject({
      waiting: expect.stringContaining("interrupted"),
    });
  });

  test("a submission counts only through its own turn, or the background turns that continue it", () => {
    const launch = { launchId: "L", request: "R1", conversation: "S" };
    const on = (turn: string) => ({ launch: "L", session: "S", turn });
    const wrote = (turn: string, sha256: string) => ({
      ...on(turn),
      event: "submission" as const,
      request: "R1",
      sha256,
    });
    const ended = (turn: string, background = 0) => ({ ...on(turn), event: "turn-end" as const, background });
    const prompted = (turn: string) => ({ ...on(turn), event: "prompt" as const });
    // Claude Code reports no interrupt: the next turn begins without a Stop for the submission's.
    expect(nativeProgress([wrote("T1", "x"), prompted("T2"), ended("T2")], launch)).toMatchObject({
      waiting: expect.stringContaining("interrupted"),
    });
    expect(
      nativeProgress(
        [wrote("T1", "x"), ended("T1", 1), prompted("T2"), ended("T2", 1), prompted("T3"), ended("T3")],
        launch,
      ),
    ).toMatchObject({ submitted: { sha256: "x" } });
    expect(nativeProgress([wrote("T1", "x"), prompted("T2"), wrote("T2", "y"), ended("T2")], launch)).toMatchObject({
      submitted: { sha256: "y" },
    });
  });

  test("a turn that ends without the request's findings is missed only once the request's prompt has arrived", () => {
    const launch = { launchId: "L", request: "R1", conversation: "S" };
    const on = (turn: string) => ({ launch: "L", session: "S", turn });
    const prompted = (turn: string, request?: string) => ({
      ...on(turn),
      event: "prompt" as const,
      ...(request && { request }),
    });
    const ended = (turn: string, background = 0) => ({ ...on(turn), event: "turn-end" as const, background });
    const missed = (observations: Parameters<typeof nativeProgress>[0], request = "R1") =>
      (nativeProgress(observations, { ...launch, request }) as { missed?: number }).missed;
    // The earlier round's last turn, before this round's prompt arrives.
    expect(missed([prompted("T0", "R0"), ended("T0")])).toBe(0);
    expect(missed([prompted("T0", "R0"), ended("T0"), prompted("T1", "R1"), ended("T1")])).toBe(1);
    // A turn that leaves background work is continued by the next, which ends it.
    expect(missed([prompted("T1", "R1"), ended("T1", 1), prompted("T2"), ended("T2")])).toBe(1);
    // A turn the person starts by typing in the pane is a turn of its own.
    expect(missed([prompted("T1", "R1"), ended("T1"), prompted("T2"), ended("T2")])).toBe(2);
    // A request revised after steering misses nothing until its own prompt arrives.
    expect(missed([prompted("T1", "R1"), ended("T1")], "R2")).toBe(0);
    expect(missed([prompted("T1", "R1"), { ...on("T1"), event: "interrupt" }])).toBe(0);
  });

  /** Hook observations the test keeps in memory and appends to itself. */
  function inMemoryObservations(fx: ReturnType<typeof nativeFixture>) {
    const logged: ReviewerObservation[] = [];
    const observations: ReviewObservations = {
      destination: () => ({ file: fx.at("events.jsonl") }),
      read: () => logged,
      record: (_review, observation) => logged.push(observation),
    };
    return { logged, observations };
  }

  /** A native Claude reviewer in a Rex pane, whose hook observations and program status the test sets. */
  function continuedClaudeTurn(fx: ReturnType<typeof nativeFixture>) {
    const pane = "block:fake-9";
    mkdirSync(fx.at("rex", "panes"), { recursive: true });
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const rexShows = (state: string, at: string) =>
      writeFileSync(
        fx.at("rex", "panes", "9.status"),
        JSON.stringify({ records: [{ app: "claude-code", state, updated_at: at }] }),
      );
    const { logged, observations } = inMemoryObservations(fx);
    const review = {
      reviewNumber: 1,
      boundary: "phase-1",
      reviewer: CLAUDE,
      conversation: "S",
      current: { round: 1, requestId: "R" },
    } as Review;
    const launch = { launchId: "L", owner: process.pid, pane, conversation: "S" };
    // Each check is a new session, since a session asks Rex about a pane at most every two seconds.
    const idle = () => reviewerSession(fx.checkout, fx.env, { pane: CALLER, observations }).idle(review, launch);
    const on = { launch: "L", session: "S", turn: "T" };
    /** The turn's prompt, then a Stop `stopAgo` seconds ago that passed a tell and continued it, and when that Stop was. */
    const stopped = (stopAgo: number) => {
      const at = ago(stopAgo);
      logged.length = 0;
      logged.push(
        { ...on, event: "prompt", at: ago(stopAgo + 10) },
        { ...on, event: "tell-continue", ref: "a1b2c3d4", at },
      );
      return at;
    };
    return { ago, rexShows, logged, idle, on, stopped };
  }

  test("a Claude Code turn a Stop continued is idle only once Rex shows it quiet after the turn's own later work", () => {
    using fx = nativeFixture();
    const { ago, rexShows, logged, idle, on, stopped } = continuedClaudeTurn(fx);
    const stop = stopped(20);

    // Rex shows the program idle at the Stop itself.
    rexShows("idle", stop);
    expect(idle()).toBe(false);
    logged.push({ ...on, event: "acknowledgement", ref: "a1b2c3d4", at: ago(10) });
    expect(idle()).toBe(false);
    // The person interrupts the turn after its acknowledgement, and no hook reports it.
    rexShows("idle", ago(5));
    expect(idle()).toBe(true);
    expect(logged.at(-1)).toMatchObject({ ...on, event: "interrupt" });
  });

  test("a Claude Code turn a Stop continued is interrupted once Rex has held it quiet for five seconds", () => {
    using fx = nativeFixture();
    const { ago, rexShows, logged, idle, on, stopped } = continuedClaudeTurn(fx);
    const interrupted = () => logged.some((each) => each.event === "interrupt");

    // The person presses Escape 1.3 s after the Stop, before the acknowledgement, and no hook reports it.
    stopped(3);
    rexShows("idle", ago(1.7));
    expect(idle()).toBe(false);
    expect(interrupted()).toBe(false);
    stopped(6.8);
    rexShows("idle", ago(5.5));
    expect(idle()).toBe(true);
    expect(logged.at(-1)).toMatchObject({ ...on, event: "interrupt" });

    // Rex shows the program idle for a moment at the Stop, then working as the turn goes on.
    stopped(0.5);
    rexShows("idle", ago(0.4));
    expect(idle()).toBe(false);
    stopped(10);
    rexShows("working", ago(8.2));
    expect(idle()).toBe(false);
    expect(interrupted()).toBe(false);
  });

  test("a hook keeps only its own agent's write of a findings file in the launch's directory, as the bytes landed", () => {
    using root = tempDir();
    const writable = join(root.path, "writable");
    mkdirSync(writable);
    const target = (harness: "claude" | "codex"): HookTarget => ({
      harness,
      launchId: "L",
      writable,
      captures: join(root.path, "captures"),
      destination: { file: join(root.path, "events.jsonl") },
    });
    const findings = join(writable, "findings-R1.json");
    writeFileSync(findings, "{}");
    const claude = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      observeHook(target("claude"), "tool-end", {
        session_id: "S",
        prompt_id: "T",
        tool_name: "Write",
        tool_input: input,
        ...extra,
      });
    expect(claude({ file_path: findings })).toEqual([
      { launch: "L", session: "S", turn: "T", event: "submission", request: "R1", sha256: digest("{}") },
    ]);
    expect(readFileSync(join(root.path, "captures", `${digest("{}")}.json`), "utf8")).toBe("{}");
    expect(claude({ file_path: findings }, { agent_id: "child" })).toEqual([]);
    expect(claude({ file_path: join(root.path, "findings-R1.json") })).toEqual([]);
    expect(claude({ file_path: join(writable, "notes.json") })).toEqual([]);
    const linked = join(writable, "findings-R2.json");
    symlinkSync(findings, linked);
    expect(claude({ file_path: linked })).toEqual([]);
    expect(observeHook(target("claude"), "interrupt", { session_id: "S", prompt_id: "T" })).toEqual([]);
    const acknowledgement = join(writable, "acknowledgement-0123abcd");
    writeFileSync(acknowledgement, "0123abcd");
    expect(claude({ file_path: acknowledgement })).toEqual([
      { launch: "L", session: "S", turn: "T", event: "acknowledgement", ref: "0123abcd" },
    ]);
    const prompted = (prompt: string) =>
      observeHook(target("claude"), "prompt", { session_id: "S", prompt_id: "T", prompt });
    expect(prompted("Read p.md and follow it. It is round 2 of review 1. It carries tell attempt 0123abcd.")).toEqual([
      expect.objectContaining({ event: "prompt", ref: "0123abcd" }),
    ]);
    expect(prompted("It carries tell attempt 0123abcd. Read p.md.")[0]).not.toHaveProperty("ref");
    expect(prompted("Read /r/round-01/prompt-R1.md and follow it. It is round 1 of review 1.")).toEqual([
      expect.objectContaining({ event: "prompt", request: "R1" }),
    ]);
    expect(prompted("Look at /r/round-01/prompt-R1.md again.")[0]).not.toHaveProperty("request");

    const patch = `*** Begin Patch\n*** Add File: ${findings}\n+{}\n*** End Patch`;
    const codex = (payload: Record<string, unknown>) =>
      observeHook(target("codex"), "tool-end", { session_id: "S", turn_id: "T", ...payload });
    expect(codex({ tool_name: "apply_patch", tool_input: { command: patch } })).toMatchObject([{ request: "R1" }]);
    expect(codex({ tool_name: "shell", tool_input: { command: patch } })).toEqual([]);
    expect(observeHook(target("codex"), "interrupt", { session_id: "S", turn_id: "T" })).toMatchObject([
      { event: "interrupt" },
    ]);
    expect(
      observeHook(target("codex"), "turn-end", { session_id: "S", turn_id: "T", background_tasks: [{}] }),
    ).toMatchObject([{ event: "turn-end", background: 1 }]);
    expect(observeHook(target("codex"), "prompt", { session_id: "S" })).toEqual([]);

    deliver(target("codex").destination, [{ launch: "L", session: "S", turn: "T", event: "interrupt" }]);
    expect(readFileSync(join(root.path, "events.jsonl"), "utf8")).toContain('"event":"interrupt"');
  });

  test("a Codex reviewer that ends its turn without submitting is reminded once in its pane, and its next write finishes the round", async () => {
    using fx = nativeFixture();
    fx.plan({ codex: [{ silent: true }, { verdict: "findings" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const path = published(await nativeRound(fx, prompt, 1, CODEX));
    expect(readFindings(readFileSync(path, "utf8"))).toMatchObject({ findings: { verdict: "findings" } });
    const request = reviewOf(prompt).current.accepted!.requestId;
    expect(fx.rounds().map(({ line }) => line)).toEqual([
      expect.stringContaining("round 1 of review 1"),
      expect.stringMatching(
        new RegExp(
          `not submitted.*findings-${request}\\.json, in a single write with your file-writing tool, then end your turn\\.$`,
        ),
      ),
    ]);
    expect(fx.launches()).toHaveLength(1);
    expect(fx.closed()).toEqual([]);
  }, 30000);

  test("a reviewer that misses again after its reminder stops the round, naming why, and the retry resumes it in a new pane", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ silent: true }, { silent: true }, { verdict: "clean" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    expect(await nativeRound(fx, prompt, 1, CLAUDE)).toEqual({
      problem: expect.stringContaining(
        "The reviewer twice ended its turn without writing its findings for round 1 with its file-writing tool",
      ),
    });
    expect(fx.rounds()).toHaveLength(2);
    const [split] = fx.splits();
    expect(fx.closed()).toEqual([split!.pane!]);
    const { conversation, current } = reviewOf(prompt);
    expect(current.launch).toBeUndefined();

    published(await nativeRound(fx, prompt, 1, CLAUDE));
    const resumed = fx.launches()[1]!.argv;
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(conversation!);
    expect(fx.rounds()).toHaveLength(3);
  }, 30000);

  test("tells waiting for the reviewer go before any reminder", async () => {
    using fx = nativeFixture();
    fx.plan({ codex: [{ silent: true }, { verdict: "clean" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const events = () => {
      const file = join(reviewPaths(reviewOf(prompt)).dir, "events.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    };
    let passes = 0;
    let missedWhileWaiting = false;
    let remindedWhileWaiting = false;
    const steering: Steering = {
      waiting() {
        const waiting = ++passes < 20;
        if (waiting && events().includes('"turn-end"')) missedWhileWaiting = true;
        if (waiting && fx.rounds().length > 1) remindedWhileWaiting = true;
        return waiting;
      },
      claim: () => undefined,
      received() {},
    };
    published(await nativeRound(fx, prompt, 1, CODEX, CALLER, steering));
    expect(missedWhileWaiting).toBe(true);
    expect(remindedWhileWaiting).toBe(false);
    expect(fx.rounds()).toHaveLength(2);
  }, 30000);

  test("a Claude Code pane Rex shows at the folder-trust dialog before any hook asks to trust the checkout, and the round goes on once it is answered", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ startCue: "trusted", verdict: "clean" }] });
    const rexShows = (state: string, msg: string) => {
      mkdirSync(fx.at("rex", "panes"), { recursive: true });
      const record = { app: "claude-code", state, kind: "permission", msg, updated_at: new Date().toISOString() };
      writeFileSync(fx.at("rex", "panes", "1.status"), JSON.stringify({ records: [record] }));
    };
    rexShows("blocked", "trust this folder");
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const said: string[] = [];
    const asking = `The reviewer in pane block:fake-1 is asking to trust ${fx.checkout}. The person answers it there, and the round goes on once the reviewer starts.`;
    const outcome = await nativeRound(fx, prompt, 1, CLAUDE, CALLER, undefined, (waiting) => {
      said.push(waiting);
      if (waiting !== asking || existsSync(join(fx.fake, "cues", "trusted"))) return;
      expect(reviewOf(prompt).current.launch?.askingTrust).toBe(fx.checkout);
      // Rex keeps its last report until the harness sends another, so the dialog still shows once hooks report.
      mkdirSync(join(fx.fake, "cues"), { recursive: true });
      writeFileSync(join(fx.fake, "cues", "trusted"), "");
    });
    published(outcome);
    expect(said).toContain(asking);
    expect(said.slice(said.lastIndexOf(asking) + 1)).not.toContain(asking);
    expect(fx.closed()).toEqual(["block:fake-1"]);
  }, 30000);

  test("a pane Rex shows blocked on anything but trust, or at trust once a hook has reported, is not asking to trust the checkout", () => {
    using fx = nativeFixture();
    const pane = "block:fake-9";
    mkdirSync(fx.at("rex", "panes"), { recursive: true });
    const rexShows = (msg: string) =>
      writeFileSync(
        fx.at("rex", "panes", "9.status"),
        JSON.stringify({
          records: [{ app: "claude-code", state: "blocked", msg, updated_at: new Date().toISOString() }],
        }),
      );
    writeFileSync(fx.at("rex", "panes", "9.pid"), String(process.pid));
    const { logged, observations } = inMemoryObservations(fx);
    const review = { reviewNumber: 1, boundary: "phase-1", reviewer: CLAUDE, current: { round: 1, requestId: "R" } };
    const launch = { launchId: "L", owner: process.pid, pane };
    // Each check is a new session, since a session asks Rex about a pane at most every two seconds.
    const follow = () =>
      reviewerSession(fx.checkout, fx.env, { pane: CALLER, observations }).follow(review as Review, launch);
    rexShows("permission needed");
    expect(follow()).not.toHaveProperty("askingTrust");
    rexShows("trust this folder");
    expect(follow()).toMatchObject({ askingTrust: fx.checkout });
    logged.push({ launch: "L", session: "S", turn: "T", event: "prompt", request: "R" });
    expect(follow()).not.toHaveProperty("askingTrust");
  });

  test("a pane closed before its findings releases the round, and the retry resumes the conversation in a new pane", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ silent: true, exit: 0 }, { verdict: "clean" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    expect(await nativeRound(fx, prompt, 1, CLAUDE)).toMatchObject({
      problem: expect.stringContaining("closed before it submitted"),
    });
    const conversation = reviewOf(prompt).conversation!;
    expect(conversation).toBeDefined();
    published(await nativeRound(fx, prompt, 1, CLAUDE));
    const resumed = fx.launches()[1]!.argv;
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(conversation);
    expect(fx.splits()).toHaveLength(2);
  }, 30000);

  test("a Codex pane that exits before the driver first follows it keeps its conversation, which the retry resumes from the review's home", async () => {
    using fx = nativeFixture();
    fx.plan({ codex: [{ silent: true, exit: 0 }, { verdict: "clean" }] });
    // The split returns only after the reviewer has begun its conversation and exited.
    rexPlan(fx, { split: [{ returnAfterMs: 3000 }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    expect(await nativeRound(fx, prompt, 1, CODEX)).toMatchObject({
      problem: expect.stringContaining("closed before it submitted"),
    });
    const conversation = reviewOf(prompt).conversation!;
    expect(conversation).toBeDefined();
    published(await nativeRound(fx, prompt, 1, CODEX));
    const resumed = fx.launches()[1]!.argv;
    expect([resumed[0], resumed.at(-2)]).toEqual(["resume", conversation]);
  }, 30000);

  test("a clean review whose pane Rex cannot close keeps it and its directory until a retry closes them, and is not superseded first", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ verdict: "clean", awaitCue: "answer" }] });
    const prompt = await roundRexCannotClose(fx);
    const { pane } = reviewOf(prompt);
    expect(pane).toBeDefined();
    expect(writablePath(pane!.launchId).some(existsSync)).toBe(true);

    const newer = fx.prompt("02-review-prompt-phase-1.md");
    const superseding = reviewLifecycle(standaloneStore(dirname(newer))).requestRound({
      reviewNumber: 2,
      boundary: "phase-1",
      prompt: newer,
      round: 1,
      requestId: crypto.randomUUID(),
      reviewer: CLAUDE,
      explicit: {},
      base: resolveBase(fx.checkout, newer, fx.env),
    });
    expect(superseding).toMatchObject({ refused: expect.stringContaining(`pane ${pane!.pane} is still open`) });

    rmSync(fx.at("rex", "down"));
    published(await nativeRound(fx, prompt, 1, CLAUDE));
    expect(fx.closed()).toEqual([pane!.pane]);
    expect(reviewOf(prompt).pane).toBeUndefined();
    expect(writablePath(pane!.launchId).some(existsSync)).toBe(false);
  }, 30000);

  test("invalid findings whose pane Rex cannot close leave it for the retry to close, which resumes the conversation in a new pane", async () => {
    using fx = nativeFixture();
    fx.plan({ claude: [{ findings: "not json", awaitCue: "answer" }, { verdict: "clean" }] });
    const prompt = await roundRexCannotClose(fx);
    const { pane, conversation } = reviewOf(prompt);
    expect(pane).toBeDefined();

    rmSync(fx.at("rex", "down"));
    published(await nativeRound(fx, prompt, 1, CLAUDE));
    expect(fx.closed()[0]).toBe(pane!.pane);
    expect(fx.splits()).toHaveLength(2);
    const resumed = fx.launches()[1]!.argv;
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(conversation!);
    expect(fx.rounds()).toHaveLength(2);
  }, 30000);

  test("a checkout with Codex command rules, or a review begun outside Rex, is refused with nothing changed", async () => {
    using fx = nativeFixture();
    mkdirSync(join(fx.checkout, ".codex", "rules"), { recursive: true });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    expect(await nativeRound(fx, prompt, 1, CODEX)).toMatchObject({ problem: expect.stringContaining(".codex/rules") });
    expect(fx.splits()).toEqual([]);
    expect(reviewOf(prompt).reviewer).toEqual(CODEX);

    using other = nativeFixture();
    other.plan({ claude: [{ verdict: "findings" }] });
    const headless = other.prompt("01-review-prompt-phase-1.md");
    published(await nativeRound(other, headless, 1, CLAUDE, null));
    other.commit("sample.txt", "upper bound: 11\n", "fix");
    expect(await nativeRound(other, headless, 2, CLAUDE)).toMatchObject({
      problem: expect.stringContaining("outside Rex"),
    });
  }, 30000);

  test("an unreachable Rex reports the failed split and keeps the review as it was", async () => {
    using fx = nativeFixture();
    mkdirSync(fx.at("rex"), { recursive: true });
    writeFileSync(fx.at("rex", "down"), "");
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    expect(await nativeRound(fx, prompt, 1, CLAUDE)).toMatchObject({
      problem: expect.stringContaining("Rex could not open the reviewer's pane"),
    });
    const review = reviewOf(prompt);
    expect(review).toMatchObject({ reviewer: CLAUDE, mode: "native" });
    expect(review.current.launch).toBeUndefined();
  }, 30000);
});

describe("Codex's reviewer policy", () => {
  test("turns off every inherited MCP server and hook, and refuses a host whose policy could override it", async () => {
    using fx = nativeFixture();
    fx.plan({ mcpServers: ["docs"], inheritedHooks: ["/project/.codex/hooks.json:stop:0:0"] });
    const headless = await headlessPolicy(fx.checkout, fx.env);
    expect(headless).toEqual({ args: expect.arrayContaining(["-c", 'mcp_servers={"docs"={enabled=false}}']) });
    const native = await nativeCodexArgs({
      checkout: fx.checkout,
      home: fx.at("home"),
      env: fx.env,
      writable: fx.at("writable"),
      launchId: "L",
      hooks: [],
    });
    expect("args" in native && native.args.join(" ")).toContain(
      'mcp_servers."docs"={command="true",args=[],enabled=false}',
    );
    const noQuestions = "-c tools.experimental_request_user_input.enabled=false";
    expect("args" in headless && headless.args.join(" ")).toContain(noQuestions);
    expect("args" in native && native.args.join(" ")).toContain(noQuestions);

    fx.plan({ mcpServers: ["docs"], stubbornServers: true });
    expect(await headlessPolicy(fx.checkout, fx.env)).toEqual({ problem: expect.stringContaining("MCP") });
    fx.plan({ startup: '{"configRequirements":{"requirements":{"allowedApprovalPolicies":["on-request"]}}}' });
    expect(await headlessPolicy(fx.checkout, fx.env)).toEqual({
      problem: expect.stringContaining("Cannot verify read-only, never-approval reviewer execution"),
    });
    fx.plan({ startup: "not json" });
    expect(await headlessPolicy(fx.checkout, fx.env)).toMatchObject({ problem: expect.any(String) });
  }, 30000);
});

describe("the round command in Rex", () => {
  test("opens the reviewer below its own pane from a copied skill and prints the accepted findings", async () => {
    using fx = nativeFixture();
    const skill = fx.at("installed", "review-loop");
    cpSync(SKILL, skill, { recursive: true });
    fx.plan({ codex: [{ verdict: "clean" }] });
    const prompt = fx.prompt("01-review-prompt-phase-1.md");
    const child = Bun.spawn(
      ["bun", join(skill, "scripts", "review.ts"), "--boundary", "phase-1", "--prompt", prompt, "--round", "1"],
      {
        cwd: fx.checkout,
        env: { ...fx.env, PATH: `${fx.at("rex-bin")}:${fx.env.PATH}`, FAKE_REX_DIR: fx.at("rex"), REX_BLOCK: CALLER },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(reviewPaths(reviewOf(prompt)).round(1).findings);
    expect(fx.splits()[0]).toMatchObject({ anchor: CALLER });
    const hook = JSON.parse(fx.launches()[0]!.env.KEYLIGHT_REVIEWER_HOOK!);
    expect(hook.destination).toEqual({ file: join(reviewPaths(reviewOf(prompt)).dir, "events.jsonl") });
    expect(fx.closed()).toHaveLength(1);
  }, 30000);
});
