// The review-loop runtime's numbered rounds, run outside Rex against scripted
// headless reviewers (cli/test/fakes/reviewer.ts) in temporary repositories.
// The rules and the reviewer session run in this process; the round command
// runs from a copy of the skill with Keylight off PATH.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { ReviewAct, ReviewerLaunch } from "../cli/test/fakes/reviewer";
import { reviewerPolicy } from "../cli/test/review-scenario";
import { git, tempDir } from "../cli/test/support";
import type { ReviewerSettings, ReviewStore, ReviewsByBoundary } from "../plugin/skills/review-loop/scripts/contracts";
import { driveRound, type RoundOutcome } from "../plugin/skills/review-loop/scripts/drive-round";
import { publishFindings, stageFindings } from "../plugin/skills/review-loop/scripts/findings";
import { readFindings } from "../plugin/skills/review-loop/scripts/findings-format";
import { HEADLESS } from "../plugin/skills/review-loop/scripts/harness";
import {
  applyReviewerChoices,
  type RoundRequest,
  reviewLifecycle,
} from "../plugin/skills/review-loop/scripts/lifecycle";
import {
  isBoundary,
  nextPromptPath,
  reviewNumberOf,
  reviewPaths,
  standaloneFolder,
} from "../plugin/skills/review-loop/scripts/review-paths";
import {
  checkoutRoot,
  resolveBase,
  reviewerChoiceProblem,
  reviewerMode,
  reviewerSession,
} from "../plugin/skills/review-loop/scripts/reviewer-session";
import { standaloneStore } from "../plugin/skills/review-loop/scripts/standalone-store";

const SKILL = join(import.meta.dir, "..", "plugin", "skills", "review-loop");
const FAKE = join(import.meta.dir, "..", "cli", "test", "fakes", "reviewer.ts");
const CODEX: ReviewerSettings = { harness: "codex", model: "gpt-6.1-sol", effort: "high" };
const CLAUDE: ReviewerSettings = { harness: "claude", model: "sonnet", effort: "medium" };

type Plan = { claude?: ReviewAct[]; codex?: ReviewAct[]; startup?: string };

function commit(checkout: string, file: string, content: string, message: string) {
  writeFileSync(join(checkout, file), content);
  git(checkout, "add", file);
  git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
}

/**
 * A repository with one change to review, a task folder for its reviews, a
 * copy of the skill, and scripted reviewers first on PATH.
 */
function reviewFixture() {
  const root = tempDir();
  const at = (...parts: string[]) => join(root.path, ...parts);
  const checkout = at("checkout");
  mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  commit(checkout, "sample.txt", "upper bound: 10\n", "sample");
  const base = git(checkout, "rev-parse", "HEAD");
  commit(checkout, "sample.txt", "upper bound: 10\nrequired: 11\n", "require 11");
  const skill = at("installed", "review-loop");
  cpSync(SKILL, skill, { recursive: true });
  const bin = at("bin");
  mkdirSync(bin);
  for (const program of ["claude", "codex"])
    writeFileSync(join(bin, program), `#!/bin/sh\nexec bun "${FAKE}" ${program} "$@"\n`, { mode: 0o755 });
  const policy = reviewerPolicy(root.path);
  const fake = at("fake");
  mkdirSync(join(fake, "cues"), { recursive: true });
  const { claudeReviewSkill } = policy;
  const inherited = Object.entries(process.env).filter(([key]) => !/^(KEYLIGHT_|REX_|CLAUDE|CODEX_)/.test(key));
  const env: Record<string, string> = {
    ...(Object.fromEntries(inherited) as Record<string, string>),
    ...policy.env,
    PATH: [policy.bin, bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    FAKE_REVIEWER_DIR: fake,
    CODEX_HOME: at("codex-home"),
    XDG_STATE_HOME: at("state"),
  };
  const reviews = at("task", "reviews");
  mkdirSync(reviews, { recursive: true });
  return {
    root,
    at,
    checkout,
    base,
    skill,
    claudeReviewSkill,
    reviews,
    env,
    plan(plan: Plan) {
      writeFileSync(join(fake, "plan.json"), JSON.stringify(plan));
    },
    launches(): ReviewerLaunch[] {
      const file = join(fake, "launches.jsonl");
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    },
    cue(name: string) {
      writeFileSync(join(fake, "cues", name), "");
    },
    prompt(name: string, front = `base: ${base}`) {
      const path = join(reviews, name);
      writeFileSync(path, `---\n${front}\n---\n\n# Review\n`);
      return path;
    },
    commit: (file: string, content: string, message: string) => commit(checkout, file, content, message),
    [Symbol.dispose]: () => root[Symbol.dispose](),
  };
}

type Fixture = ReturnType<typeof reviewFixture>;

interface Asked {
  boundary?: string;
  prompt: string;
  round: number;
  reviewer?: Partial<ReviewerSettings>;
  replacement?: string;
}

/** Requests a round and drives it once, as the round command does when no other process works on it. */
async function runRound(fx: Fixture, asked: Asked): Promise<RoundOutcome | { refused: string; lost?: true }> {
  const store = standaloneStore(dirname(asked.prompt));
  const lifecycle = reviewLifecycle(store);
  const explicit = asked.reviewer ?? CODEX;
  const decision = lifecycle.requestRound({
    reviewNumber: reviewNumberOf(asked.prompt)!,
    boundary: asked.boundary ?? "phase-1",
    prompt: asked.prompt,
    round: asked.round,
    requestId: crypto.randomUUID(),
    reviewer: applyReviewerChoices(CODEX, explicit),
    explicit,
    base: resolveBase(fx.checkout, asked.prompt, fx.env),
    replacementContext: asked.replacement,
  });
  if ("refused" in decision) return decision;
  return driveRound(decision.review, { lifecycle, session: reviewerSession(fx.checkout, fx.env), owner: process.pid });
}

function published(outcome: RoundOutcome | { refused: string }): string {
  if (!("published" in outcome)) throw new Error(`expected a published round: ${JSON.stringify(outcome)}`);
  return outcome.published;
}

/** Round 1 of review 1 of phase-1, requested with a known id. */
const firstRound = (prompt: string, base: string): RoundRequest => ({
  reviewNumber: 1,
  boundary: "phase-1",
  prompt,
  round: 1,
  requestId: "request-1",
  reviewer: CODEX,
  explicit: {},
  base: { commit: base },
});

const prompt = (launch: ReviewerLaunch) => launch.argv[launch.program === "codex" ? launch.argv.length - 1 : 1]!;

describe("a numbered round", () => {
  test("Codex reviews, then re-reviews the fix in the same conversation", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "findings", conversation: "thread-1" }, { verdict: "clean" }] });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const first = published(await runRound(fx, { prompt: path, round: 1 }));
    expect(first).toBe(join(fx.reviews, "01-phase-1", "round-01", "findings.json"));
    expect(readFindings(readFileSync(first, "utf8"))).toMatchObject({ findings: { verdict: "findings" } });

    const [launch] = fx.launches();
    expect(launch!.cwd).toBe(fx.checkout);
    expect(launch!.argv.slice(0, 10)).toEqual([
      "exec",
      "-C",
      fx.checkout,
      "-s",
      "read-only",
      "-c",
      'approval_policy="never"',
      "-c",
      "notify=[]",
      "--ignore-rules",
    ]);
    expect(launch!.argv.join(" ")).toContain("--disable hooks");
    expect(launch!.argv.join(" ")).toContain(
      `--json -m gpt-6.1-sol -c model_reasoning_effort="high" --output-schema ${SKILL}/findings-schema.json -o`,
    );
    expect(prompt(launch!)).toContain(`Base commit: ${fx.base}`);
    expect(prompt(launch!)).toContain(`Review prompt: ${path}`);
    expect(launch!.argv).not.toContain("resume");

    fx.commit("sample.txt", "upper bound: 11\nrequired: 11\n", "raise the bound");
    const ledger = reviewPaths({ prompt: path, reviewNumber: 1, boundary: "phase-1" }).ledger;
    writeFileSync(
      ledger,
      `${JSON.stringify({ round: 1, id: "S1", outcome: "fixed" })}\n${JSON.stringify({ round: 2, id: "S1" })}\nnot json\n`,
    );
    const second = published(await runRound(fx, { prompt: path, round: 2 }));
    expect(second).toBe(join(fx.reviews, "01-phase-1", "round-02", "findings.json"));
    const resumed = fx.launches()[1]!;
    expect(resumed.argv.slice(-3, -1)).toEqual(["resume", "thread-1"]);
    expect(prompt(resumed)).toContain(join(fx.reviews, "01-phase-1", "round-01", "remediation.md"));
    expect(prompt(resumed)).toContain("S1 (rounds 1, 2)");

    expect(published(await runRound(fx, { prompt: path, round: 2 }))).toBe(second);
    expect(fx.launches()).toHaveLength(2);
    expect(await runRound(fx, { prompt: path, round: 3 })).toMatchObject({
      refused: expect.stringContaining("was clean at round 2"),
    });
  }, 30000);

  test("Claude Code reviews in restricted print mode and resumes by the session id it was given", async () => {
    using fx = reviewFixture();
    fx.plan({ claude: [{ verdict: "findings" }, { verdict: "clean" }] });
    const path = fx.prompt("03-review-prompt-implementation.md");
    const asked = { boundary: "implementation", prompt: path, reviewer: CLAUDE };
    published(await runRound(fx, { ...asked, round: 1 }));
    const [launch] = fx.launches();
    const argv = launch!.argv;
    const session = argv[argv.indexOf("--session-id") + 1]!;
    expect(argv.slice(0, 1)).toEqual(["-p"]);
    expect(argv[1]).toStartWith(`Read ${fx.claudeReviewSkill}/SKILL.md and follow it as the code-review skill.\n`);
    expect(argv.slice(2, 4)).toEqual(["--output-format", "json"]);
    expect(JSON.parse(argv[argv.indexOf("--json-schema") + 1]!)).toEqual(
      JSON.parse(readFileSync(join(SKILL, "findings-schema.json"), "utf8")),
    );
    expect(argv.join(" ")).toContain(
      "--model sonnet --effort medium --restricted --strict-mcp-config --tools Read,Glob,Grep,Agent,Bash --permission-mode dontAsk --permission-prompts none",
    );
    expect(argv.slice(-6)).toEqual([
      "--add-dir",
      SKILL,
      "--add-dir",
      fx.claudeReviewSkill,
      "--add-dir",
      dirname(fx.reviews),
    ]);
    expect(launch!.env).toEqual({ CLAUDE_CONFIG_DIR: fx.env.CLAUDE_CONFIG_DIR! });

    fx.commit("sample.txt", "upper bound: 11\nrequired: 11\n", "raise the bound");
    published(await runRound(fx, { ...asked, round: 2, reviewer: { harness: "claude" } }));
    const resumed = fx.launches()[1]!.argv;
    expect(resumed.slice(resumed.indexOf("--resume"), resumed.indexOf("--resume") + 2)).toEqual(["--resume", session]);
    expect(resumed).not.toContain("--session-id");
  }, 30000);

  test("the reviewer inherits nothing naming the caller's session or pane", async () => {
    using fx = reviewFixture();
    fx.plan({ claude: [{ verdict: "clean" }] });
    const caller = {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "caller",
      CLAUDE_EFFORT: "max",
      CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
      KEYLIGHT_STEP: "implement-outline",
      REX_BLOCK: "pane",
      CODEX_THREAD_ID: "thread",
    };
    Object.assign(fx.env, caller);
    published(await runRound(fx, { prompt: fx.prompt("01-review-prompt-phase-1.md"), round: 1, reviewer: CLAUDE }));
    expect(Object.keys(fx.launches()[0]!.env)).toEqual(["CLAUDE_CONFIG_DIR"]);
  }, 30000);

  test("a run without an acceptable answer leaves the round open, and the next request recovers it", async () => {
    using fx = reviewFixture();
    const actionableClean = JSON.stringify({
      verdict: "clean",
      summary: "",
      standards: [
        {
          id: "S1",
          severity: "blocking",
          file: "a",
          line: null,
          sibling_sites: [],
          finding: "f",
          requires_design_decision: false,
        },
      ],
      spec: [],
    });
    fx.plan({
      codex: [
        { exit: 1, stderr: "model unavailable", conversation: "thread-9" },
        { findings: actionableClean },
        { findings: "{}" },
        { findings: "not json" },
        { verdict: "clean" },
      ],
    });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const asked = { prompt: path, round: 1 };
    const failed = await runRound(fx, asked);
    const problem = "problem" in failed ? failed.problem : "";
    expect(problem).toContain("exited with status 1.\nmodel unavailable");
    expect(problem).toContain(`Log: ${join(fx.reviews, "01-phase-1", "round-01", "reviewer-")}`);
    expect(await runRound(fx, asked)).toMatchObject({ problem: expect.stringContaining("S1 still need remediation") });
    expect(await runRound(fx, asked)).toMatchObject({ problem: expect.stringContaining("findings has no verdict") });
    expect(await runRound(fx, asked)).toMatchObject({ problem: expect.stringContaining("not JSON") });
    published(await runRound(fx, asked));
    const launches = fx.launches();
    expect(launches).toHaveLength(5);
    // The failed run's conversation is kept and resumed rather than started over.
    for (const later of launches.slice(1)) expect(later.argv.slice(-3, -1)).toEqual(["resume", "thread-9"]);
  }, 30000);

  test("a reviewer reporting another conversation than the one it resumed is not accepted", async () => {
    using fx = reviewFixture();
    fx.plan({ claude: [{ verdict: "findings" }, { verdict: "clean", conversation: "someone-else" }] });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    published(await runRound(fx, { prompt: path, round: 1, reviewer: CLAUDE }));
    fx.commit("sample.txt", "upper bound: 11\n", "fix");
    expect(await runRound(fx, { prompt: path, round: 2, reviewer: CLAUDE })).toMatchObject({
      problem: expect.stringContaining("reported conversation someone-else"),
    });
    published(await runRound(fx, { prompt: path, round: 2, reviewer: CLAUDE }));
    const [first, refused, retried] = fx.launches().map((launch) => launch.argv);
    const session = first![first!.indexOf("--session-id") + 1];
    expect(refused![refused!.indexOf("--resume") + 1]).toBe(session);
    expect(retried![retried!.indexOf("--resume") + 1]).toBe(session);
  }, 30000);

  test("refuses to launch a reviewer whose restrictions cannot be verified", async () => {
    using fx = reviewFixture();
    fx.plan({
      startup:
        '{"appServerVersion":"0.178.0","configRequirements":{"requirements":{"allowedApprovalPolicies":["on-request"]}}}',
    });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    expect(await runRound(fx, { prompt: path, round: 1 })).toMatchObject({
      problem: expect.stringContaining("Cannot verify read-only, never-approval reviewer execution"),
    });
    expect(fx.launches()).toEqual([]);

    const claudePrompt = fx.prompt("02-review-prompt-phase-2.md");
    mkdirSync(fx.env.FIXTURE_CLAUDE_MANAGED!);
    writeFileSync(join(fx.env.FIXTURE_CLAUDE_MANAGED!, "managed-settings.json"), "{}");
    expect(await runRound(fx, { boundary: "phase-2", prompt: claudePrompt, round: 1, reviewer: CLAUDE })).toMatchObject(
      {
        problem: expect.stringContaining("Claude Code applies managed settings at"),
      },
    );
    expect(fx.launches()).toEqual([]);

    rmSync(join(fx.env.FIXTURE_CLAUDE_MANAGED!, "managed-settings.json"));
    const preferences = fx.env.FIXTURE_MANAGED_PREFERENCES!;
    for (const profile of [preferences, join(preferences, userInfo().username)]) {
      const plist = join(profile, "com.anthropic.claudecode.plist");
      mkdirSync(profile, { recursive: true });
      writeFileSync(plist, "");
      expect(
        await runRound(fx, { boundary: "phase-2", prompt: claudePrompt, round: 1, reviewer: CLAUDE }),
      ).toMatchObject({ problem: expect.stringContaining("applies managed settings at") });
      rmSync(plist);
    }
    rmSync(join(fx.claudeReviewSkill, "SKILL.md"));
    expect(await runRound(fx, { boundary: "phase-2", prompt: claudePrompt, round: 1, reviewer: CLAUDE })).toMatchObject(
      { problem: expect.stringContaining(`needs the code-review skill in ${fx.claudeReviewSkill}`) },
    );
    expect(fx.launches()).toEqual([]);

    writeFileSync(join(fx.claudeReviewSkill, "SKILL.md"), "# code-review\n");
    fx.plan({ claude: [{ verdict: "clean" }] });
    published(await runRound(fx, { boundary: "phase-2", prompt: claudePrompt, round: 1, reviewer: CLAUDE }));

    fx.env.PATH = [dirname(process.execPath), "/usr/bin", "/bin"].join(":");
    const missing = fx.prompt("03-review-prompt-phase-3.md");
    expect(await runRound(fx, { boundary: "phase-3", prompt: missing, round: 1 })).toMatchObject({
      problem: "`codex` is not on PATH.",
    });
  }, 30000);

  test("checks the base, the committed diff and a clean checkout before each round", async () => {
    using fx = reviewFixture();
    const path = fx.prompt("01-review-prompt-phase-1.md");
    writeFileSync(join(fx.checkout, "stray.txt"), "");
    expect(await runRound(fx, { prompt: path, round: 1 })).toMatchObject({
      problem: expect.stringContaining("has uncommitted changes"),
    });
    rmSync(join(fx.checkout, "stray.txt"));

    const empty = fx.prompt("02-review-prompt-phase-2.md", `base: ${git(fx.checkout, "rev-parse", "HEAD")}`);
    expect(await runRound(fx, { boundary: "phase-2", prompt: empty, round: 1 })).toMatchObject({
      problem: expect.stringContaining("Nothing is committed"),
    });

    const unknown = fx.prompt("03-review-prompt-phase-3.md", "base: no-such-ref");
    expect(await runRound(fx, { boundary: "phase-3", prompt: unknown, round: 1 })).toMatchObject({
      refused: expect.stringContaining("The base no-such-ref in"),
    });
    const merged = fx.prompt("04-review-prompt-phase-4.md", "task: demo");
    expect(resolveBase(fx.checkout, merged, fx.env)).toEqual({ commit: git(fx.checkout, "rev-parse", "HEAD") });
    git(fx.checkout, "checkout", "-q", "-b", "topic", fx.base);
    git(fx.checkout, "branch", "-q", "-D", "main");
    expect(resolveBase(fx.checkout, merged, fx.env)).toMatchObject({
      problem: expect.stringContaining("names no base"),
    });
    expect(resolveBase(fx.checkout, join(fx.reviews, "09-missing.md"), fx.env)).toMatchObject({
      problem: expect.stringContaining("Write it first"),
    });
    expect(checkoutRoot(fx.reviews, fx.env)).toBeUndefined();
  }, 30000);

  test("a conversation the harness lost waits for a replacement brief, then a new reviewer finishes the round", async () => {
    using fx = reviewFixture();
    fx.plan({
      codex: [
        { verdict: "findings", conversation: "thread-1" },
        { verdict: "clean", conversation: "thread-2" },
      ],
    });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    published(await runRound(fx, { prompt: path, round: 1 }));
    fx.commit("sample.txt", "upper bound: 11\n", "fix");
    rmSync(fx.env.CODEX_HOME!, { recursive: true });

    const lost = await runRound(fx, { prompt: path, round: 2 });
    expect(lost).toMatchObject({ lost: true, problem: expect.stringContaining("conversation thread-1 is gone") });
    expect(await runRound(fx, { prompt: path, round: 2 })).toMatchObject({
      lost: true,
      refused: expect.stringContaining("Retry round 2 with --replacement-context"),
    });
    expect(fx.launches()).toHaveLength(1);

    const replaced = published(await runRound(fx, { prompt: path, round: 2, replacement: "S1 was fixed in abc123." }));
    expect(replaced).toBe(join(fx.reviews, "01-phase-1", "round-02", "findings.json"));
    const replacement = fx.launches()[1]!;
    expect(replacement.argv).not.toContain("resume");
    expect(prompt(replacement)).toContain("You take over round 2 from a reviewer whose conversation was lost");
    expect(prompt(replacement)).toContain("S1 was fixed in abc123.");
    expect(await runRound(fx, { prompt: path, round: 2, replacement: "again" })).toMatchObject({
      refused: expect.stringContaining("is not lost"),
    });
    const store = standaloneStore(fx.reviews).read();
    expect(store["phase-1"]).toMatchObject({ conversation: "thread-2", current: { round: 2 } });
    expect(store["phase-1"]!.current.replacement).toBeUndefined();
  }, 30000);

  test("an accepted round is published from its staged bytes after a crash, and a changed file is never replaced", async () => {
    using fx = reviewFixture();
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const store = standaloneStore(fx.reviews);
    const lifecycle = reviewLifecycle(store);
    const request = firstRound(path, fx.base);
    const { review } = lifecycle.requestRound(request) as { review: never };
    lifecycle.claimLaunch({ ...request, launchId: "launch-1", owner: process.pid });
    const bytes = '{"verdict":"clean","summary":"","standards":[],"spec":[]}';
    const staged = stageFindings(review, bytes);
    if (!("staged" in staged)) throw new Error(staged.problem);
    lifecycle.acceptRound({ boundary: "phase-1", launchId: "launch-1", ...staged });

    const session = reviewerSession(fx.checkout, fx.env);
    const accepted = store.read()["phase-1"]!;
    const target = join(fx.reviews, "01-phase-1", "round-01", "findings.json");
    expect(await driveRound(accepted, { lifecycle, session, owner: process.pid })).toEqual({
      published: target,
      verdict: "clean",
    });
    expect(readFileSync(target, "utf8")).toBe(bytes);
    expect(fx.launches()).toEqual([]);
    expect(lifecycle.acceptRound({ boundary: "phase-1", launchId: "launch-1", ...staged })).toMatchObject({
      review: { current: { accepted: staged.staged } },
    });

    writeFileSync(target, bytes.replace("clean", "findings"));
    expect(await driveRound(accepted, { lifecycle, session, owner: process.pid })).toMatchObject({
      problem: expect.stringContaining("does not hold the findings accepted for round 1"),
    });
    expect(readFileSync(target, "utf8")).toContain("findings");
    rmSync(target);
    mkdirSync(target);
    expect(publishFindings(accepted, staged.staged)).toMatchObject({ problem: expect.stringContaining(target) });
    rmSync(target, { recursive: true });
    expect(publishFindings(accepted, staged.staged)).toMatchObject({
      problem: expect.stringContaining("are in neither"),
    });
    const stagedPath = reviewPaths(accepted).staged("request-1");
    mkdirSync(dirname(stagedPath), { recursive: true });
    writeFileSync(stagedPath, "{}");
    expect(publishFindings(accepted, staged.staged)).toMatchObject({ problem: expect.stringContaining(stagedPath) });
  }, 30000);

  test("a launch whose driver is gone is taken over, and one whose reviewer still runs is waited on", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "clean" }] });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const store = standaloneStore(fx.reviews);
    const lifecycle = reviewLifecycle(store);
    const request = firstRound(path, fx.base);
    lifecycle.requestRound(request);
    const ended = Bun.spawn(["true"]);
    await ended.exited;
    const sleeper = Bun.spawn(["sleep", "30"]);
    const work = { lifecycle, session: reviewerSession(fx.checkout, fx.env), owner: process.pid };
    try {
      lifecycle.claimLaunch({ ...request, launchId: "mine", owner: process.pid });
      expect(await driveRound(store.read()["phase-1"]!, work)).toMatchObject({
        waiting: expect.stringContaining("Another reviewer is working"),
      });
      expect(lifecycle.claimLaunch({ ...request, launchId: "other", owner: process.pid })).toMatchObject({
        refused: expect.stringContaining("Another reviewer"),
      });

      lifecycle.releaseLaunch({ boundary: "phase-1", reviewNumber: 1, launchId: "mine", problem: "stopped" });
      lifecycle.claimLaunch({ ...request, launchId: "orphaned", owner: ended.pid });
      lifecycle.recordProcess({ boundary: "phase-1", reviewNumber: 1, launchId: "orphaned" }, { pid: sleeper.pid });
      expect(await driveRound(store.read()["phase-1"]!, work)).toMatchObject({
        waiting: expect.stringContaining(`reviewer process ${sleeper.pid}`),
      });
    } finally {
      sleeper.kill();
      await sleeper.exited;
    }
    // The orphaned reviewer's conversation outlived it, so the next launch continues it.
    const kept = join(fx.env.CODEX_HOME!, "sessions", "2026", "12", "16", "rollout-2026-12-16T00-00-00-thread-7.jsonl");
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, "");
    lifecycle.recordProcess(
      { boundary: "phase-1", reviewNumber: 1, launchId: "orphaned" },
      { pid: sleeper.pid, conversation: "thread-7" },
    );
    published(await driveRound(store.read()["phase-1"]!, work));
    expect(fx.launches()).toHaveLength(1);
    expect(fx.launches()[0]!.argv.slice(-3, -1)).toEqual(["resume", "thread-7"]);
  }, 30000);

  test("interrupting the round ends its reviewer and leaves the round to retry", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "clean", awaitCue: "never" }] });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const store = standaloneStore(fx.reviews);
    const lifecycle = reviewLifecycle(store);
    const { review } = lifecycle.requestRound(firstRound(path, fx.base)) as { review: never };
    const interrupt = new AbortController();
    const work = {
      lifecycle,
      session: reviewerSession(fx.checkout, fx.env),
      owner: process.pid,
      signal: interrupt.signal,
    };
    const pending = driveRound(review, work);
    while (!store.read()["phase-1"]!.current.launch?.process) await Bun.sleep(20);
    await Bun.sleep(500);
    interrupt.abort();
    expect(await pending).toMatchObject({ problem: expect.stringContaining("The review was interrupted.") });
    expect(store.read()["phase-1"]!.current).toMatchObject({ problem: expect.stringContaining("interrupted") });
    expect(store.read()["phase-1"]!.current.launch).toBeUndefined();
  }, 30000);
});

describe("review rules", () => {
  function memoryStore(): ReviewStore & { reviews: ReviewsByBoundary } {
    const reviews: ReviewsByBoundary = {};
    return { reviews, change: (apply) => apply(reviews) };
  }
  const ask = (overrides: Partial<RoundRequest> = {}): RoundRequest => ({
    reviewNumber: 1,
    boundary: "phase-1",
    prompt: "/t/reviews/01-review-prompt-phase-1.md",
    round: 1,
    requestId: crypto.randomUUID(),
    reviewer: CODEX,
    explicit: {},
    base: { commit: "abc" },
    ...overrides,
  });
  const verdict = (
    lifecycle: ReturnType<typeof reviewLifecycle>,
    store: { reviews: ReviewsByBoundary },
    clean: boolean,
  ) => {
    const { current, reviewNumber } = store.reviews["phase-1"]!;
    lifecycle.claimLaunch({ ...ask(), round: current.round, requestId: current.requestId, launchId: "l", owner: 1 });
    const staged = {
      reviewNumber,
      round: current.round,
      requestId: current.requestId,
      verdict: clean ? ("clean" as const) : ("findings" as const),
      sha256: "d",
    };
    return lifecycle.acceptRound({ boundary: "phase-1", launchId: "l", staged });
  };

  test("a prompt number and its boundary are reserved together, and an open review cannot be bypassed", () => {
    const store = memoryStore();
    const lifecycle = reviewLifecycle(store);
    expect(lifecycle.requestRound(ask({ round: 2 }))).toEqual({
      refused: "review 1 of phase-1 has not started. Request round 1.",
    });
    expect(lifecycle.requestRound(ask({ base: { problem: "no base" } }))).toEqual({ refused: "no base" });
    expect(lifecycle.requestRound(ask({ replacementContext: "x" }))).toMatchObject({
      refused: expect.stringContaining("no lost"),
    });
    expect(lifecycle.requestRound(ask())).toMatchObject({ review: { reviewNumber: 1, base: "abc" } });
    expect(lifecycle.requestRound(ask({ boundary: "phase-2", prompt: "/t/reviews/01-x.md" }))).toMatchObject({
      refused: expect.stringContaining("Review 1 already covers phase-1"),
    });
    expect(lifecycle.requestRound(ask({ prompt: "/t/reviews/01-other.md" }))).toMatchObject({
      refused: expect.stringContaining("belongs to /t/reviews/01-review-prompt-phase-1.md"),
    });
    expect(lifecycle.requestRound(ask({ reviewNumber: 2, prompt: "/t/reviews/02-fix.md" }))).toMatchObject({
      refused: expect.stringContaining("still open at round 1"),
    });
    expect(lifecycle.requestRound(ask({ round: 2 }))).toMatchObject({
      refused: "Round 1 of review 1 of phase-1 is still open.",
    });
    expect(lifecycle.requestRound(ask({ round: 3 }))).toMatchObject({
      refused: expect.stringContaining("Retry round 1"),
    });

    verdict(lifecycle, store, false);
    expect(lifecycle.requestRound(ask({ reviewNumber: 2, prompt: "/t/reviews/02-fix.md" }))).toMatchObject({
      refused: expect.stringContaining("still open"),
    });
    expect(lifecycle.requestRound(ask({ round: 2 }))).toMatchObject({ review: { current: { round: 2 } } });
    verdict(lifecycle, store, true);
    expect(lifecycle.requestRound(ask({ reviewNumber: 2, prompt: "/t/reviews/02-fix.md" }))).toMatchObject({
      review: { reviewNumber: 2, current: { round: 1 } },
    });
    expect(lifecycle.requestRound(ask())).toEqual({ refused: "review 1 of phase-1 was superseded by review 2." });
    expect(lifecycle.requestRound(ask({ boundary: "phase-2", prompt: "/t/reviews/01-x.md" }))).toMatchObject({
      refused: expect.stringContaining("Review 1 already covers phase-1"),
    });
  });

  test("a review keeps the reviewer it was pinned to", () => {
    const store = memoryStore();
    const lifecycle = reviewLifecycle(store);
    lifecycle.requestRound(ask({ reviewer: CLAUDE, explicit: CLAUDE }));
    expect(lifecycle.requestRound(ask({ explicit: { harness: "claude", effort: "medium" } }))).toMatchObject({
      review: {},
    });
    expect(lifecycle.requestRound(ask({ explicit: { effort: "high" } }))).toMatchObject({
      refused: expect.stringContaining("a different effort needs a new review prompt"),
    });
  });

  test("only the current request's launch can finish a round", () => {
    const store = memoryStore();
    const lifecycle = reviewLifecycle(store);
    const first = ask();
    lifecycle.requestRound(first);
    const staged = { reviewNumber: 1, round: 1, requestId: first.requestId, verdict: "clean" as const, sha256: "a" };
    expect(lifecycle.claimLaunch({ ...first, requestId: "retired", launchId: "l", owner: 1 })).toMatchObject({
      refused: expect.stringContaining("changed before its reviewer launched"),
    });
    lifecycle.claimLaunch({ ...first, launchId: "l", owner: 1 });
    expect(lifecycle.acceptRound({ boundary: "phase-1", launchId: "other", staged })).toMatchObject({
      refused: expect.stringContaining("no longer owns round 1"),
    });
    expect(
      lifecycle.acceptRound({ boundary: "phase-1", launchId: "l", staged: { ...staged, requestId: "retired" } }),
    ).toMatchObject({ refused: expect.stringContaining("no longer current") });
    lifecycle.acceptRound({ boundary: "phase-1", launchId: "l", staged });
    expect(
      lifecycle.acceptRound({ boundary: "phase-1", launchId: "l", staged: { ...staged, sha256: "b" } }),
    ).toMatchObject({
      refused: expect.stringContaining("already accepted other findings"),
    });
    expect(lifecycle.claimLaunch({ ...first, launchId: "late", owner: 1 })).toMatchObject({
      refused: expect.stringContaining("already accepted"),
    });
  });

  test("a lost conversation admits only a replacement for the same round", () => {
    const store = memoryStore();
    const lifecycle = reviewLifecycle(store);
    const first = ask();
    lifecycle.requestRound(first);
    lifecycle.claimLaunch({ ...first, launchId: "l", owner: 1 });
    lifecycle.releaseLaunch({ boundary: "phase-1", reviewNumber: 1, launchId: "l", problem: "gone", lost: true });
    expect(lifecycle.claimLaunch({ ...first, launchId: "m", owner: 1 })).toMatchObject({ lost: true });
    expect(lifecycle.requestRound(ask({ round: 2, replacementContext: "brief" }))).toMatchObject({
      refused: expect.stringContaining("is not lost"),
    });
    const replaced = lifecycle.requestRound(ask({ replacementContext: "brief" }));
    expect(replaced).toMatchObject({ review: { current: { round: 1, replacement: "brief" } } });
    expect(store.reviews["phase-1"]!.current.requestId).not.toBe(first.requestId);
  });

  test("explicit choices override the default, and another harness drops its model and effort", () => {
    expect(applyReviewerChoices(CODEX, { effort: "medium" })).toEqual({ ...CODEX, effort: "medium" });
    expect(applyReviewerChoices(CODEX, { harness: "claude" })).toEqual({ harness: "claude" });
    expect(applyReviewerChoices(CODEX, { harness: "claude", model: "opus" })).toEqual({
      harness: "claude",
      model: "opus",
    });
    expect(reviewerChoiceProblem({ harness: "gemini" as never })).toContain("claude or codex");
    expect(reviewerChoiceProblem({ harness: "claude", model: "--dangerously-skip-permissions" })).toContain(
      "not a model",
    );
    expect(reviewerChoiceProblem({ harness: "codex", effort: "max" })).toContain("codex takes effort");
    expect(reviewerChoiceProblem(CLAUDE)).toBeUndefined();
  });

  test("a review inside Rex reports that it needs a native reviewer pane", () => {
    expect(reviewerMode({ REX_BLOCK: "pane" })).toMatchObject({ problem: expect.stringContaining("outside Rex") });
    expect(reviewerMode({})).toBe("headless");
  });

  test("a suggested prompt takes the next number in the folder, reserving nothing", () => {
    using folder = tempDir();
    const reviews = join(folder.path, "reviews");
    expect(nextPromptPath(reviews, "phase-3")).toBe(join(reviews, "01-review-prompt-phase-3.md"));
    mkdirSync(join(reviews, "07-phase-3"), { recursive: true });
    writeFileSync(join(reviews, "notes.md"), "");
    expect(nextPromptPath(reviews, "phase-3-fix")).toBe(join(reviews, "08-review-prompt-phase-3-fix.md"));
    expect(reviewNumberOf(join(reviews, "08-review-prompt-phase-3-fix.md"))).toBe(8);
    expect(reviewNumberOf(join(reviews, "review-prompt.md"))).toBeUndefined();
    expect([isBoundary("phase-3-fix"), isBoundary("Phase 3"), isBoundary("-x")]).toEqual([true, false, false]);
  });

  test("a review nobody gave a folder to keeps its files outside the checkout, apart from other checkouts", () => {
    const folder = standaloneFolder("/work/app", { XDG_STATE_HOME: "/state" });
    expect(folder).toMatch(/^\/state\/keylight-review\/app-[0-9a-f]{8}$/);
    expect(standaloneFolder("/other/app", { XDG_STATE_HOME: "/state" })).not.toBe(folder);
    expect(standaloneFolder("/work/app", {})).toStartWith(join(homedir(), ".local", "state", "keylight-review"));
  });
});

describe("headless providers", () => {
  test("Claude Code's result names its session, its failure or its missing structured output", () => {
    const read = (event: object) => HEADLESS.claude.read(`warning\n${JSON.stringify(event)}\n`, undefined);
    expect(HEADLESS.claude.read("", undefined)).toEqual({ problem: "Claude Code ended without a result" });
    expect(read({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "s" })).toEqual({
      conversation: "s",
      problem: "Claude Code reported error_max_turns",
    });
    expect(read({ type: "result", subtype: "success", is_error: false, session_id: "s" })).toEqual({
      conversation: "s",
      problem: "Claude Code returned no structured output",
    });
  });

  test("Codex's events name its thread and any failure, and its output file holds the answer", () => {
    const thread = '{"type":"thread.started","thread_id":"t"}';
    expect(HEADLESS.codex.read(`${thread}\n{"type":"error","message":"stream lost"}`, "{}")).toEqual({
      conversation: "t",
      problem: "stream lost",
    });
    expect(HEADLESS.codex.read(`${thread}\n{"type":"turn.failed","error":{"message":"quota"}}`, "{}")).toMatchObject({
      problem: "quota",
    });
    expect(HEADLESS.codex.read(thread, " ")).toEqual({ conversation: "t", problem: "Codex wrote no final message" });
  });

  test("a conversation is found only where its harness keeps it, by an id that cannot widen the search", () => {
    using home = tempDir();
    mkdirSync(join(home.path, "sessions", "2026", "12"), { recursive: true });
    writeFileSync(join(home.path, "sessions", "2026", "12", "rollout-x-abc.jsonl"), "");
    expect(HEADLESS.codex.conversationExists("abc", { CODEX_HOME: home.path })).toBe(true);
    expect(HEADLESS.codex.conversationExists("*", { CODEX_HOME: home.path })).toBe(false);
    expect(HEADLESS.claude.conversationExists("abc", { CLAUDE_CONFIG_DIR: join(home.path, "missing") })).toBe(false);
  });
});

describe("the round command from a copied skill", () => {
  function command(fx: Fixture, args: string[], env: Record<string, string> = {}) {
    return Bun.spawn(["bun", join(fx.skill, "scripts", "review.ts"), ...args], {
      cwd: fx.checkout,
      env: { ...fx.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  async function run(fx: Fixture, args: string[], env?: Record<string, string>) {
    const child = command(fx, args, env);
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  }

  test("runs a round with the standalone Codex reviewer and prints where its findings are", async () => {
    using fx = reviewFixture();
    expect(Bun.which("keylight", { PATH: fx.env.PATH })).toBeNull();
    fx.plan({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const path = fx.prompt("01-review-prompt-phase-1.md");
    const args = ["--boundary", "phase-1", "--prompt", path];
    const first = await run(fx, [...args, "--round", "1"]);
    expect(first).toMatchObject({ code: 0, stdout: join(fx.reviews, "01-phase-1", "round-01", "findings.json") });
    expect(fx.launches()[0]!.argv.join(" ")).toContain(`-m gpt-6.1-sol -c model_reasoning_effort="high"`);
    expect(fx.launches()[0]!.argv.join(" ")).toContain(`--output-schema ${fx.skill}/findings-schema.json`);
    fx.commit("sample.txt", "upper bound: 11\n", "fix");
    expect(await run(fx, [...args, "--round", "2"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("round-02"),
    });
    expect(await run(fx, [...args, "--round", "2", "--harness", "claude"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("cannot change its reviewer"),
    });
  }, 30000);

  test("a prompt reached through a task link is the same review, kept in the real folder", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const real = fx.prompt("01-review-prompt-phase-1.md");
    const link = fx.at("task-link");
    symlinkSync(dirname(fx.reviews), link);
    const viaLink = ["--boundary", "phase-1", "--prompt", join(link, "reviews", "01-review-prompt-phase-1.md")];
    expect(await run(fx, [...viaLink, "--round", "1"])).toMatchObject({
      code: 0,
      stdout: join(realpathSync(fx.reviews), "01-phase-1", "round-01", "findings.json"),
    });
    expect(fx.launches()[0]!.argv.join(" ")).not.toContain(link);
    fx.commit("sample.txt", "upper bound: 11\n", "fix");
    expect(await run(fx, ["--boundary", "phase-1", "--prompt", real, "--round", "2"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("round-02"),
    });
  }, 30000);

  test("a repeated request joins the running round instead of starting a second reviewer", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "clean", awaitCue: "answer" }] });
    const args = ["--boundary", "phase-1", "--prompt", fx.prompt("01-review-prompt-phase-1.md"), "--round", "1"];
    const first = run(fx, args);
    await Bun.sleep(1500);
    const second = run(fx, args);
    await Bun.sleep(1500);
    fx.cue("answer");
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ code: 0 });
    expect(b).toMatchObject({ code: 0, stdout: a.stdout, stderr: expect.stringContaining("Waiting for it to finish") });
    expect(fx.launches()).toHaveLength(1);
  }, 30000);

  test("a lost conversation exits 3 until the caller brings a replacement brief", async () => {
    using fx = reviewFixture();
    fx.plan({ codex: [{ verdict: "findings", forget: true }, { verdict: "clean" }] });
    const args = ["--boundary", "phase-1", "--prompt", fx.prompt("01-review-prompt-phase-1.md")];
    expect(await run(fx, [...args, "--round", "1"])).toMatchObject({ code: 0 });
    fx.commit("sample.txt", "upper bound: 11\n", "fix");
    expect(await run(fx, [...args, "--round", "2"])).toMatchObject({
      code: 3,
      stderr: expect.stringContaining("--replacement-context"),
    });
    expect(await run(fx, [...args, "--round", "2", "--replacement-context", "S1 is fixed."])).toMatchObject({
      code: 0,
    });
  }, 30000);

  test("suggests the next review prompt in the folder it is given, or in one outside the checkout", async () => {
    using fx = reviewFixture();
    mkdirSync(join(fx.reviews, "07-phase-3"));
    expect(await run(fx, ["--next-prompt", "phase-3-fix", "--folder", dirname(fx.reviews)])).toEqual({
      code: 0,
      stdout: join(fx.reviews, "08-review-prompt-phase-3-fix.md"),
      stderr: "",
    });
    const suggested = await run(fx, ["--next-prompt", "phase-1"]);
    expect(suggested.stdout).toStartWith(join(fx.env.XDG_STATE_HOME!, "keylight-review", "checkout-"));
    expect(suggested.stdout).toEndWith("/reviews/01-review-prompt-phase-1.md");
    expect(existsSync(dirname(suggested.stdout))).toBe(true);
  }, 30000);

  test.each([
    { args: ["--round", "1"], error: "are required" },
    { args: ["--boundary", "Phase 1", "--prompt", "01-x.md", "--round", "1"], error: "lowercase kebab case" },
    { args: ["--boundary", "phase-1", "--prompt", "x.md", "--round", "1"], error: "must start with its number" },
    { args: ["--boundary", "phase-1", "--prompt", "01-x.md", "--round", "0"], error: "positive whole number" },
    {
      args: ["--boundary", "phase-1", "--prompt", "01-x.md", "--round", "1", "--effort", "max"],
      error: "codex takes effort",
    },
    { args: ["--next-prompt", "Phase 3"], error: "lowercase kebab case" },
    { args: ["--rounds", "1"], error: "Unknown option" },
  ])("rejects $args before anything launches", async ({ args, error }) => {
    using fx = reviewFixture();
    expect(await run(fx, [...args])).toMatchObject({ code: 2, stderr: expect.stringContaining(error) });
    expect(fx.launches()).toEqual([]);
  });

  test("refuses inside Rex until a native reviewer pane exists", async () => {
    using fx = reviewFixture();
    const args = ["--boundary", "phase-1", "--prompt", fx.prompt("01-review-prompt-phase-1.md"), "--round", "1"];
    expect(await run(fx, args, { REX_BLOCK: "pane" })).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("outside Rex"),
    });
    expect(await run(fx, ["--help"])).toMatchObject({ code: 0, stdout: expect.stringContaining("--next-prompt") });
  });

  test("inside a workflow step, a signal to the command reaches Keylight's round, and the command waits for it", async () => {
    using fx = reviewFixture();
    const ended = fx.at("keylight-ended");
    writeFileSync(
      fx.at("bin", "keylight"),
      `#!/bin/sh\ntrap 'echo "$1 $2" > "${ended}"; exit 7' TERM\necho started >&2\nwhile :; do sleep 0.1; done\n`,
      { mode: 0o755 },
    );
    const args = ["--boundary", "phase-1", "--prompt", fx.prompt("01-review-prompt-phase-1.md"), "--round", "1"];
    const child = command(fx, args, { KEYLIGHT_REVIEW_CONTEXT: "{}" });
    const stderr = child.stderr.getReader();
    await stderr.read();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(7);
    expect(readFileSync(ended, "utf8")).toBe("step review\n");
  }, 30000);
});
