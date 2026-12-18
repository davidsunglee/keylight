// Every supported way to start a review, through the same round command: a
// supervised implementation step in Rex, an implementation step run from the
// CLI inside or outside Rex, and the installed skill invoked from either
// harness, inside or outside Rex, with or without Keylight on PATH. Each case
// runs one scenario: a round with a finding, its remediation, and a clean
// re-review in the same reviewer conversation.

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Review, ReviewerHarness } from "../../plugin/skills/review-loop/scripts/contracts";
import { readFindings } from "../../plugin/skills/review-loop/scripts/findings-format";
import { standaloneStore } from "../../plugin/skills/review-loop/scripts/standalone-store";
import { lendSnapshot, TaskRecord } from "../record";
import { reviewDriver } from "../review";
import { loadSettings } from "../settings";
import { taskSteps } from "../step-progress";
import type { StoredProgress } from "../step-progress/stored";
import type { ReviewerLaunch } from "./fakes/reviewer";
import { commit, openImplementation, REVIEW_SKILL, reviewScenario, STEP } from "./review-scenario";
import { readRecord } from "./run-support";
import { appendEvent, eventually, type FakeHarness, type FakeRex, fakeRex, git, spawnKeylight } from "./support";

type Harness = ReviewerHarness;
const HARNESSES: Harness[] = ["claude", "codex"];
const CALLER = "block:caller";
const FAKES = join(import.meta.dir, "fakes");
const KEYLIGHT_ENTRY = join(import.meta.dir, "..", "keylight.ts");

interface Case {
  via: "supervisor" | "cli" | "skill";
  /** The harness of the session that asks for the rounds. */
  invoker: Harness;
  reviewer: Harness;
  rex: boolean;
  supervisor?: Harness;
  /** Whether `keylight` is on the invoking session's PATH. */
  keylight?: boolean;
}

const CASES: Case[] = [
  ...HARNESSES.flatMap((supervisor) =>
    HARNESSES.flatMap((invoker) =>
      HARNESSES.map((reviewer): Case => ({ via: "supervisor", supervisor, invoker, reviewer, rex: true })),
    ),
  ),
  ...HARNESSES.flatMap((invoker) =>
    HARNESSES.flatMap((reviewer) => [true, false].map((rex): Case => ({ via: "cli", invoker, reviewer, rex }))),
  ),
  ...HARNESSES.flatMap((invoker) =>
    HARNESSES.flatMap((reviewer) =>
      [true, false].flatMap((rex) =>
        [true, false].map((keylight): Case => ({ via: "skill", invoker, reviewer, rex, keylight })),
      ),
    ),
  ),
];

const caseName = ({ via, supervisor, invoker, reviewer, rex, keylight }: Case) =>
  [
    via,
    supervisor && `${supervisor} supervisor`,
    `${invoker} invoker`,
    `${reviewer} reviewer`,
    rex ? "in Rex" : "outside Rex",
    keylight !== undefined && (keylight ? "with Keylight" : "without Keylight"),
  ]
    .filter(Boolean)
    .join(", ");

/** The variables naming a harness session, as each harness sets them in its tools' environment, and none of the other's. */
const sessionVars = (harness: Harness, id: string): Record<string, string | undefined> =>
  harness === "claude"
    ? { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: id, CODEX_THREAD_ID: undefined }
    : { CLAUDECODE: undefined, CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: id };

/** The reviewer a case expects: the step's configured one in a workflow, the standalone default or the caller's choice otherwise. */
const CONFIGURED = {
  claude: { model: "sonnet", effort: "medium" },
  codex: { model: "gpt-6.1-terra", effort: "medium" },
};
const STANDALONE_CODEX = { model: "gpt-6.1-sol", effort: "high" };

function expectedReviewer({ via, reviewer }: Case) {
  if (via !== "skill") return { harness: reviewer, ...CONFIGURED[reviewer] };
  return reviewer === "codex"
    ? { harness: reviewer, ...STANDALONE_CODEX }
    : { harness: reviewer, ...CONFIGURED.claude };
}

/** What a skill caller passes on round 1 to choose the case's reviewer; a workflow caller passes nothing. */
const reviewerChoices = (c: Case) =>
  c.via === "skill" && c.reviewer === "claude"
    ? ["--harness", "claude", "--model", "sonnet", "--effort", "medium"]
    : [];

interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

async function roundCommand(script: string, args: string[], env: Record<string, string | undefined>, cwd: string) {
  const merged = Object.entries({ ...process.env, ...env }).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  const child = Bun.spawn([process.execPath, script, ...args], {
    cwd,
    env: Object.fromEntries(merged),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr } satisfies Output;
}

/** What a round command that failed said, or nothing for one that succeeded. */
const failure = ({ code, stderr }: Output) => (code === 0 ? "" : `exit ${code}: ${stderr}`);

/** A case's review, as the session that asks for its rounds sees it. */
interface Invocation extends Disposable {
  harness: FakeHarness;
  rex?: FakeRex;
  checkout: string;
  /** Runs round `n` through the round command, as the invoking session does, while any supervising runner drives it. */
  round(n: number, ...choices: string[]): Promise<Output>;
  /** The review as its store keeps it. */
  review(): Review | undefined;
  /** Waits for whoever drives the reviewer to release it once the review is clean. */
  released(): Promise<unknown>;
  /** What hand-off sees: the step's evidence in a workflow, the accepted verdict standalone. */
  handOff(): string;
  /** Runs `keylight <argv>` as the case's supervisor session, from its own Rex pane. */
  supervise?(...argv: string[]): Promise<Output>;
}

function workflowInvocation(c: Case): Invocation {
  const { model, effort } = CONFIGURED[c.reviewer];
  const config = `profiles:\n  ${c.invoker}:\n    steps:\n      ${STEP}: { reviewer: { harness: ${c.reviewer}, model: ${model}, effort: ${effort} } }\n`;
  const supervised = c.via === "supervisor";
  const context = { ...(c.rex && { pane: CALLER }), ...(supervised && { supervised: true }) };
  const fx = openImplementation(config, c.invoker, context, c.invoker);
  const rex = c.rex ? fakeRex(fx.repo.home) : undefined;
  const session = { ...sessionVars(c.invoker, "s1"), ...(supervised && { KEYLIGHT_STEP_LAUNCH: "L1" }) };
  if (supervised)
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
  const prompt = fx.prompt();
  const review = () => lendSnapshot<StoredProgress>(readRecord(fx.repo)).reviews?.[STEP]?.implementation;
  // The supervising runner's pass: its tracking snapshot names the open occurrence's reviews, which its driver takes.
  const pass = (() => {
    if (!supervised) return () => {};
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    return () => {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
    };
  })();
  const supervise = c.supervisor && rex ? supervisorSession(fx, rex, c.supervisor) : undefined;
  return {
    harness: fx.harness,
    rex,
    checkout: fx.repo.checkout,
    async round(n, ...choices) {
      const args = ["--boundary", "implementation", "--prompt", prompt, "--round", String(n), ...choices];
      const waiting = roundCommand(join(REVIEW_SKILL, "scripts", "review.ts"), args, session, fx.repo.checkout);
      let done = false;
      void waiting.then(() => {
        done = true;
      });
      while (supervised && !done) {
        pass();
        await Bun.sleep(100);
      }
      return waiting;
    },
    review,
    released: () =>
      eventually(() => {
        pass();
        return review()?.pane === undefined;
      }, "the clean reviewer's pane to close"),
    handOff: fx.evidence,
    supervise,
    [Symbol.dispose]: () => {
      rex?.[Symbol.dispose]();
      fx[Symbol.dispose]();
    },
  };
}

/** Registers a supervisor session of `harness` in a pane of its own, as `keylight step open` does, and runs Keylight as it. */
function supervisorSession(fx: ReturnType<typeof openImplementation>, rex: FakeRex, harness: Harness) {
  const pane = rex.standIn();
  readRecord(fx.repo).recordSupervisor(pane, () => null, `${harness}:supervisor`);
  const env = {
    REX_BLOCK: pane,
    KEYLIGHT_STEP: undefined,
    KEYLIGHT_TASK_FOLDER: undefined,
    KEYLIGHT_REVIEW_CONTEXT: undefined,
    ...sessionVars(harness, "supervisor"),
  };
  return (...argv: string[]) => spawnKeylight(argv, { env, signal: AbortSignal.timeout(15_000) });
}

/**
 * A directory of the programs the invoking session finds: the scripted
 * harnesses and Rex, and Keylight only when the case has it.
 */
function invokerBin(root: string, keylight: boolean) {
  const bin = join(root, "invoker-bin");
  mkdirSync(bin, { recursive: true });
  const wrapper = (name: string, line: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" ${line} "$@"\n`, { mode: 0o755 });
  for (const program of HARNESSES) wrapper(program, `"${join(FAKES, "harness.ts")}" ${program}`);
  wrapper("rex", `"${join(FAKES, "rex.ts")}"`);
  if (keylight) wrapper("keylight", `"${KEYLIGHT_ENTRY}"`);
  const rest = (process.env.PATH ?? "").split(":").filter((dir) => dir && !existsSync(join(dir, "keylight")));
  return [bin, ...rest].join(":");
}

function skillInvocation(c: Case): Invocation {
  const fx = reviewScenario();
  const rex = c.rex ? fakeRex(fx.repo.home) : undefined;
  const { checkout, outside } = fx.repo;
  const skill = join(outside, "installed", "review-loop");
  cpSync(REVIEW_SKILL, skill, { recursive: true });
  const PATH = invokerBin(outside, c.keylight!);
  expect(Bun.which("keylight", { PATH }) !== null).toBe(c.keylight!);
  const base = git(checkout, "rev-parse", "HEAD");
  Bun.spawnSync(["sh", "-c", commit("feature.txt", "first", "add the feature")], { cwd: checkout });
  const reviews = join(outside, "standalone", "reviews");
  mkdirSync(reviews, { recursive: true });
  const prompt = join(reviews, "01-review-prompt-phase-1.md");
  writeFileSync(prompt, `---\nbase: ${base}\n---\n\n# Review\n`);
  const session = {
    ...sessionVars(c.invoker, "invoker"),
    PATH,
    REX_BLOCK: c.rex ? CALLER : undefined,
    REX_SESSION: undefined,
    REX_SERVER: undefined,
    KEYLIGHT_TASK: undefined,
    KEYLIGHT_TASK_FOLDER: undefined,
    KEYLIGHT_STEP: undefined,
    KEYLIGHT_REVIEW_CONTEXT: undefined,
    TMPDIR: join(outside, "tmp"),
  };
  mkdirSync(session.TMPDIR, { recursive: true });
  const review = () => standaloneStore(reviews).read()["phase-1"];
  return {
    harness: fx.harness,
    rex,
    checkout,
    round: (n, ...choices) =>
      roundCommand(
        join(skill, "scripts", "review.ts"),
        ["--boundary", "phase-1", "--prompt", prompt, "--round", String(n), ...choices],
        session,
        checkout,
      ),
    review,
    released: () => eventually(() => review()?.pane === undefined, "the clean reviewer's pane to close"),
    handOff: () => review()?.current.accepted?.verdict ?? "unaccepted",
    [Symbol.dispose]: () => {
      rex?.[Symbol.dispose]();
      fx[Symbol.dispose]();
    },
  };
}

/** The restrictions every launch of the reviewer carries, by harness and mode. */
function expectRestricted(launch: ReviewerLaunch, reviewer: Harness, native: boolean) {
  const { argv, env } = launch;
  if (reviewer === "claude") {
    expect(argv).toEqual(
      expect.arrayContaining(["--restricted", "--strict-mcp-config", "--tools", "--permission-mode", "dontAsk"]),
    );
    expect(argv.includes("-p")).toBe(!native);
  } else {
    expect(argv).toContain('approval_policy="never"');
    if (native) expect(argv.some((arg) => arg.startsWith("default_permissions="))).toBe(true);
    else expect(argv.slice(argv.indexOf("-s"), argv.indexOf("-s") + 2)).toEqual(["-s", "read-only"]);
  }
  expect(Object.keys(env)).not.toContainAnyValues([
    "KEYLIGHT_TASK",
    "KEYLIGHT_STEP",
    "KEYLIGHT_REVIEW_CONTEXT",
    "REX_BLOCK",
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
  ]);
}

function expectChosen(launch: ReviewerLaunch, { harness, model, effort }: ReturnType<typeof expectedReviewer>) {
  const args = launch.argv.join(" ");
  expect(launch.program).toBe(harness);
  if (harness === "claude") expect(args).toContain(`--model ${model} --effort ${effort}`);
  else expect(args).toContain(`-m ${model} -c model_reasoning_effort="${effort}"`);
}

/** The lines a native reviewer was given, one per round it took. */
function nativeRounds(): string[] {
  const file = join(process.env.FAKE_HARNESS_DIR!, "reviewer", "rounds.jsonl");
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { line: string }).line)
    : [];
}

/** What a headless launch was asked: the prompt argument, after `-p` for Claude Code and last for Codex. */
const headlessPrompt = ({ program, argv }: ReviewerLaunch) => (program === "claude" ? argv[1]! : argv.at(-1)!);

/** The conversation a headless launch resumes, if it resumes one. */
function resumedConversation({ program, argv }: ReviewerLaunch) {
  const flag = argv.indexOf(program === "claude" ? "--resume" : "resume");
  return flag === -1 ? undefined : argv[flag + 1];
}

async function runScenario(c: Case) {
  using inv = c.via === "skill" ? skillInvocation(c) : workflowInvocation(c);
  const expected = expectedReviewer(c);
  inv.harness.review({ [c.reviewer]: [{ verdict: "findings" }, { verdict: "clean" }] });

  const first = await inv.round(1, ...reviewerChoices(c));
  expect(failure(first)).toBe("");
  expect(first.stdout).toMatch(/round-01\/findings\.json$/);
  if (c.rex)
    expect(first.stderr).toContain(
      c.via === "supervisor" ? "The implementation runner drives round 1" : "works on round 1 in pane block:fake-1",
    );
  expect(readFindings(readFileSync(first.stdout, "utf8"))).toMatchObject({ findings: { verdict: "findings" } });
  expect(inv.review()?.reviewer).toEqual(expected);
  const started = inv.review()?.conversation;
  if (c.via !== "skill")
    expect(inv.handOff()).toBe("review 1 of implementation has findings to remediate from round 1");

  if (inv.supervise) {
    const told = await inv.supervise("step", "tell", "--reviewer", "implementation", "--", STEP, "Check the bound.");
    expect(told).toMatchObject({ code: 0, stdout: expect.stringContaining("implementation reviewer (review 1)") });
    if (c.supervisor === "codex") inv.harness.plan({ queue: [{ exit: 0 }] });
  }

  const remediation = join(dirname(first.stdout), "remediation.md");
  writeFileSync(remediation, "S1: raised the bound to the requirement.\n");
  Bun.spawnSync(["sh", "-c", commit("feature.txt", "fixed", "fix the finding")], { cwd: inv.checkout });
  const second = await inv.round(2);
  expect(failure(second)).toBe("");
  expect(second.stdout).toMatch(/round-02\/findings\.json$/);
  expect(readFindings(readFileSync(second.stdout, "utf8"))).toMatchObject({ findings: { verdict: "clean" } });

  const launches = inv.harness.reviewerLaunches().filter((launch) => launch.program === c.reviewer);
  const native = c.rex;
  expect(launches.map((launch) => launch.env.KEYLIGHT_REVIEWER_HOOK !== undefined)).toEqual(
    native ? [true] : [false, false],
  );
  for (const launch of launches) {
    expectChosen(launch, expected);
    expectRestricted(launch, c.reviewer, native);
  }
  if (native) {
    expect(inv.rex!.splits()).toEqual([expect.objectContaining({ anchor: CALLER, side: "below", focus: "false" })]);
    expect(nativeRounds()).toEqual([
      expect.stringContaining("round 1 of review 1"),
      inv.supervise
        ? expect.stringMatching(/round 2 of review 1[\s\S]*It carries tell attempt [0-9a-f]{8}\./)
        : expect.stringContaining("round 2 of review 1"),
    ]);
    await inv.released();
  } else {
    expect(started).toBeString();
    expect(launches.map(resumedConversation)).toEqual([undefined, started]);
    expect(headlessPrompt(launches[1]!)).toContain(`The prior findings were remediated in: ${remediation}`);
  }
  expect(inv.review()?.current).toMatchObject({ round: 2, accepted: { verdict: "clean" } });
  expect(inv.handOff()).toBe("clean");
  if (inv.supervise) {
    const reported = await inv.supervise("task", "wait");
    expect(reported).toMatchObject({
      code: 0,
      stdout: expect.stringMatching(
        new RegExp(`${STEP}'s implementation reviewer's turn for tell attempt [0-9a-f]{8} ended\\. Review 1\\.`),
      ),
    });
    const wakes = inv.harness.launches().filter(({ program, argv }) => program === "codex" && argv[0] === "queue");
    expect(wakes.map(({ argv }) => argv.slice(1, 3))).toEqual(
      c.supervisor === "codex" ? [["--thread", "supervisor"]] : [],
    );
    const status = await inv.supervise("task", "status");
    expect(Bun.YAML.parse(status.stdout)).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({
          step: STEP,
          reviews: [{ boundary: "implementation", reviewNumber: 1, round: 2, state: "clean" }],
        }),
      ]),
    });
  }
}

describe.serial("every supported review invocation", () => {
  test.each(CASES.map((c) => [caseName(c), c] as const))("%s", (_, c) => runScenario(c), 60_000);

  test("covers each supported combination once", () => {
    expect(CASES).toHaveLength(32);
    expect(new Set(CASES.map(caseName)).size).toBe(32);
  });
});

describe.serial("outside the supported combinations", () => {
  test("a supervised step's review outside Rex is refused, with nothing launched", async () => {
    using fx = openImplementation("", undefined, { supervised: true });
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    const args = ["--boundary", "implementation", "--prompt", fx.prompt(), "--round", "1"];
    const refused = await roundCommand(
      join(REVIEW_SKILL, "scripts", "review.ts"),
      args,
      { KEYLIGHT_STEP_LAUNCH: "L1" },
      fx.repo.checkout,
    );
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining("runs its reviewer in a Rex pane") });
    expect(fx.harness.reviewerLaunches()).toEqual([]);
  });
});

describe.serial("a workflow review's exceptions, through the round command", () => {
  const roundOf = (fx: ReturnType<typeof openImplementation>, prompt: string, n: number, ...more: string[]) =>
    roundCommand(
      join(REVIEW_SKILL, "scripts", "review.ts"),
      ["--boundary", "implementation", "--prompt", prompt, "--round", String(n), ...more],
      {},
      fx.repo.checkout,
    );

  test("a finding that needs the person's decision holds hand-off until the next round, asked after the answer, is clean", async () => {
    using fx = openImplementation();
    const decision = JSON.stringify({
      verdict: "findings",
      summary: "Standards: 0. Spec: 1.",
      standards: [],
      spec: [
        {
          id: "P1",
          severity: "blocking",
          file: "feature.txt",
          line: 1,
          sibling_sites: [],
          finding: "The spec allows two readings of the bound.",
          requires_design_decision: true,
        },
      ],
    });
    fx.harness.review({ codex: [{ findings: decision }, { verdict: "clean" }] });
    const prompt = fx.prompt();
    const first = await roundOf(fx, prompt, 1);
    expect(failure(first)).toBe("");
    expect(fx.evidence()).toBe("review 1 of implementation has findings to remediate from round 1");

    writeFileSync(join(dirname(first.stdout), "remediation.md"), "P1: the person chose the inclusive reading.\n");
    Bun.spawnSync(["sh", "-c", commit("feature.txt", "inclusive", "apply the decision")], { cwd: fx.repo.checkout });
    expect(await roundOf(fx, prompt, 2)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
  }, 30_000);

  test("a lost reviewer conversation exits 3 through Keylight until the session brings a replacement brief", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ verdict: "findings", forget: true }, { verdict: "clean" }] });
    const prompt = fx.prompt();
    expect(await roundOf(fx, prompt, 1)).toMatchObject({ code: 0 });
    Bun.spawnSync(["sh", "-c", commit("feature.txt", "fixed", "fix the finding")], { cwd: fx.repo.checkout });

    const lost = await roundOf(fx, prompt, 2);
    expect(lost).toMatchObject({ code: 3, stderr: expect.stringContaining("--replacement-context") });
    expect(fx.evidence()).toContain("review 1 of implementation");
    expect(fx.harness.reviewerLaunches()).toHaveLength(1);

    const brief = "S1 was fixed by raising the bound.";
    expect(await roundOf(fx, prompt, 2, "--replacement-context", brief)).toMatchObject({ code: 0 });
    const replacement = fx.harness.reviewerLaunches()[1]!;
    expect(replacement.argv).not.toContain("resume");
    expect(headlessPrompt(replacement)).toContain(brief);
    expect(fx.evidence()).toBe("clean");
  }, 30_000);
});
