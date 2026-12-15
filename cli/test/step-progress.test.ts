// The step progress module through its entrance, against real task files:
// distinct instances of one task record stand for the processes that share
// it, observations go through the step's log, and evidence checks are scripts
// that a second process interrupts at a marker.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../hooks";
import { TaskRecord } from "../record";
import { loadSettings } from "../settings";
import { logObservation, matchSubmission, type TellTarget } from "../step-progress";
import { type RecordWithSteps, withSteps } from "./run-support";
import { eventReader, keylight, scopedEnv, tempDir } from "./support";

type Observation = Parameters<typeof logObservation>[2];

const WORKFLOW = [
  "defaults: { workflow: two }",
  "workflows:",
  "  two: { description: A test workflow., steps: [research, tdd] }",
  "  one: { description: A shorter workflow., steps: [tdd] }",
  "",
].join("\n");

/**
 * A check that marks its start and passes once `checked` appears, or fails
 * once `failed` does, so another process can act in between.
 */
const MARKED_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  "touch checking",
  "for i in $(seq 1 400); do test -f checked && exit 0; test -f failed && exit 1; sleep 0.025; done",
  "exit 1",
];
const REVISION_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  'test -f revision || { echo "revision is missing" >&2; exit 1; }',
];

const indent = (lines: string[]) => lines.join("\n        ");

/**
 * A task "demo" in a fresh folder whose research step's check waits at a
 * marker and whose tdd step's check wants a revision file, with both
 * documents written.
 */
function task() {
  const dir = tempDir();
  const folder = join(dir.path, "task");
  const configDir = join(dir.path, "config");
  mkdirSync(folder);
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, "config.yaml"),
    `${WORKFLOW}steps:\n  research:\n    check: |\n        ${indent(MARKED_CHECK)}\n  tdd:\n    check: |\n        ${indent(REVISION_CHECK)}\n`,
  );
  writeFileSync(join(folder, "02-research-demo.md"), "# Research\n");
  writeFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
  const settings = loadSettings(configDir);
  TaskRecord.create(folder, { workflow: "two", profile: "claude", checkout: dir.path }, settings);
  /** Another instance of the task's record, as a second process opens it. */
  const open = (): RecordWithSteps => withSteps(TaskRecord.open(folder)!, settings);
  return { folder, configDir, open, [Symbol.dispose]: () => dir[Symbol.dispose]() };
}

const PANE = "block:runner";

/** `name` opened by a supervised runner in PANE, in a codex session "thread", with the target of its launch "a". */
function supervisedStep(record: RecordWithSteps, name: string): TellTarget {
  const { since } = record.takeRunner(PANE, () => null);
  record.openStep(name, { harness: "codex", id: "thread" }, { pane: PANE });
  return { step: name, occurrence: record.step(name)!.occurrence!, session: "thread", pane: PANE, since, launch: "a" };
}

/** Finishes `name` as a manual run does, through its evidence check, whose evidence the test has put in place. */
function finish(record: RecordWithSteps, name: string) {
  const step = record.progress(name);
  const checked = step.checkEvidence(record.step(name)?.occurrence);
  if ("problem" in checked) throw new Error(checked.problem);
  expect(step.finish(checked.token)).toBe(true);
}

function acceptTell(record: RecordWithSteps, target: TellTarget, words: string) {
  const step = record.progress(target.step);
  const route = step.tellTarget();
  if (route.via !== "live") throw new Error(`${target.step} would resume`);
  return step.acceptTell(route.token, words, target);
}

function claimSubmission(record: RecordWithSteps, target: TellTarget) {
  const step = record.progress(target.step);
  return step.claimSubmission(step.tellTarget().token, target);
}

/** What the harness observes of `target`'s turn `turn`: the tell's prompt, its end, or the session's exit. */
function observe(folder: string, target: TellTarget, kind: "prompt" | "turn-end" | "exit", turn: string, ref?: string) {
  const { occurrence, launch, session } = target;
  const observed: Record<typeof kind, Observation> = {
    prompt: { event: "prompt", by: "harness", session, turn, ...(ref && { ref }) },
    "turn-end": { event: "turn-end", session, turn, background: 0 },
    exit: { event: "exit", code: 1 },
  };
  logObservation(folder, target.step, { ...observed[kind], occurrence, launch });
}

/**
 * A second process that waits for the evidence check to start, then accepts a
 * tell for `target` or logs `observation` through its own instance of the
 * record, and lets the check pass; or opens the step afresh and fails it.
 */
function interrupt(
  { folder, configDir }: { folder: string; configDir: string },
  name: string,
  act:
    | { tell: { target: TellTarget; words: string } }
    | { observation: Observation }
    | { reopen: { harness: "claude"; id: string } },
) {
  const module = (path: string) => JSON.stringify(join(import.meta.dir, path));
  const script = `
    const { existsSync, writeFileSync } = await import("node:fs");
    const { TaskRecord } = await import(${module("../record.ts")});
    const { loadSettings } = await import(${module("../settings.ts")});
    const { logObservation, taskSteps } = await import(${module("../step-progress/index.ts")});
    const [folder, configDir, name, act] = process.argv.slice(1);
    while (!existsSync(folder + "/checking")) Bun.sleepSync(5);
    const { tell, observation, reopen } = JSON.parse(act);
    const step = taskSteps(TaskRecord.open(folder), { task: "demo", settings: loadSettings(configDir) }).step(name);
    if (tell) step.acceptTell(step.tellTarget().token, tell.words, tell.target);
    else if (reopen) step.open(reopen);
    else logObservation(folder, name, observation);
    writeFileSync(folder + (reopen ? "/failed" : "/checked"), "");
  `;
  return Bun.spawn([process.execPath, "-e", script, folder, configDir, name, JSON.stringify(act)], {
    stderr: "inherit",
  });
}

describe("a step's completion", () => {
  test("a manual finish stands only while the step is as its evidence check read it", () => {
    using demo = task();
    const record = demo.open();
    const first = record.openStep("tdd", { harness: "claude", id: "s" });
    const progress = record.progress("tdd");
    expect(progress.checkEvidence(first)).toEqual({ problem: "its check did not pass: revision is missing" });
    writeFileSync(join(demo.folder, "revision"), "");

    const checked = progress.checkEvidence(first);
    if ("problem" in checked) throw new Error(checked.problem);
    const other = demo.open();
    logObservation(demo.folder, "tdd", { event: "prompt", by: "person", session: "s" });
    expect(progress.finish(checked.token)).toBe(false);
    expect(other.step("tdd")?.status).toBe("open");

    const again = progress.checkEvidence(first);
    if ("problem" in again) throw new Error(again.problem);
    const replacement = other.openStep("tdd", { harness: "claude", id: "s" });
    expect(progress.finish(again.token)).toBe(false);

    progress.recordSession("s2", first);
    expect(progress.checkEvidence(first)).toEqual({ problem: "it changed while its session ran" });
    expect(demo.open().step("tdd")?.session?.id).toBe("s");
    const current = progress.checkEvidence(replacement);
    if ("problem" in current) throw new Error(current.problem);
    expect(progress.finish(current.token)).toBe(true);
    expect(demo.open().step("tdd")).toMatchObject({ status: "done", session: { id: "s" } });
  });

  test("a manual run's failed check is not reported once another run replaced its occurrence", async () => {
    using demo = task();
    const record = demo.open();
    const first = record.openStep("research", { harness: "claude", id: "s" });
    const replaced = interrupt(demo, "research", { reopen: { harness: "claude", id: "s2" } });
    expect(record.progress("research").checkEvidence(first)).toEqual({
      problem: "it changed while its evidence was checked",
    });
    expect(await replaced.exited).toBe(0);
    expect(demo.open().step("research")).toMatchObject({ status: "open", session: { id: "s2" } });
  });

  test("a prompt during an answer's evidence check refuses the answer, and a tell asks for a fresh one", async () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "research");
    const prompted = interrupt(demo, "research", {
      observation: { event: "prompt", by: "person", session: "thread", occurrence: target.occurrence, launch: "a" },
    });
    expect(() => record.progress("research").answer("done")).toThrow(
      "research changed while checking its evidence. Answer again for its current state.",
    );
    expect(await prompted.exited).toBe(0);
    expect(demo.open().step("research")?.checkingAnswer).toBeUndefined();

    for (const marker of ["checking", "checked"]) Bun.spawnSync(["rm", join(demo.folder, marker)]);
    const told = interrupt(demo, "research", { tell: { target, words: "Cover the empty case." } });
    expect(record.progress("research").answer("done")).toEqual({ deferred: true });
    expect(await told.exited).toBe(0);
    expect(demo.open().step("research")).toMatchObject({ freshAnswer: true, queuedTell: true });
    expect(demo.open().step("research")?.answer).toBeUndefined();
  });

  test("the runner's conclusion stands only while nothing reached the step during its check", async () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "research");
    const { occurrence } = target;
    logObservation(demo.folder, "research", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    observe(demo.folder, target, "prompt", "t1");
    logObservation(demo.folder, "research", { event: "delivery", session: "thread", occurrence, launch: "a" });
    observe(demo.folder, target, "turn-end", "t1");
    const action = record.progress("research").track({ sessionRunning: true });
    if (action.do !== "conclude") throw new Error(`the runner would ${action.do}`);

    const prompted = interrupt(demo, "research", {
      observation: { event: "prompt", by: "person", session: "thread", occurrence, launch: "a" },
    });
    expect(record.progress("research").conclude(action.token)).toBeUndefined();
    expect(await prompted.exited).toBe(0);
    expect(demo.open().step("research")?.status).toBe("open");
  });
});

describe("a hold", () => {
  test("binds to the occurrence and runner it read", () => {
    using demo = task();
    const runner = demo.open();
    supervisedStep(runner, "research");
    const supervisor = demo.open().progress("research");
    const stale = supervisor.holdTarget();
    writeFileSync(join(demo.folder, "checked"), "");
    finish(runner, "research");
    expect(() => supervisor.hold(stale.token, true)).toThrow("no longer the targeted open step");
    runner.openStep("research", { harness: "codex", id: "thread" }, { pane: PANE });
    expect(() => supervisor.hold(stale.token, true)).toThrow("no longer the targeted open step");

    const read = supervisor.holdTarget();
    expect(read.pane).toBe(PANE);
    expect(() => supervisor.hold(read.token, false)).toThrow("no live supervised runner");
    runner.releaseRunner(PANE);
    runner.takeRunner(PANE, () => null);
    expect(() => supervisor.hold(read.token, true)).toThrow("no live supervised runner");
    expect(demo.open().step("research")?.heldAt).toBeUndefined();

    runner.openStep("research", { harness: "codex", id: "thread" }, { pane: PANE, continuing: true });
    const current = supervisor.holdTarget();
    expect(supervisor.hold(current.token, true)).toBe(true);
    expect(supervisor.hold(supervisor.holdTarget().token, true)).toBe(false);
    expect(demo.open().step("research")?.heldAt).toEqual(expect.any(String));
    expect(supervisor.release()).toBe(true);
    expect(demo.open().step("research")?.heldAt).toBeUndefined();
  });

  test("and its release cache the state from a tell's turn the log ended before any runner reconciled it", () => {
    using demo = task();
    const runner = demo.open();
    const target = supervisedStep(runner, "research");
    const { occurrence } = target;
    logObservation(demo.folder, "research", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    acceptTell(runner, target, "Use the sample.");
    const { ref } = claimSubmission(runner, target)!;
    observe(demo.folder, target, "prompt", "the-turn", ref);
    observe(demo.folder, target, "turn-end", "the-turn");
    observe(demo.folder, target, "exit", "the-turn");
    const supervisor = demo.open().progress("research");
    expect(supervisor.hold(supervisor.holdTarget().token, true)).toBe(true);
    expect(demo.open().step("research")?.state).toMatchObject({ is: "problem" });
    expect(supervisor.release()).toBe(true);
    expect(demo.open().step("research")?.state).toMatchObject({ is: "problem" });
  });
});

describe("tells", () => {
  test("of two processes claiming the same waiting tells, or the same report, one wins", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    record.recordSupervisor("supervisor", () => null);
    acceptTell(record, target, "Use the sample.");
    const first = demo.open().progress("tdd");
    const second = demo.open().progress("tdd");
    const [early, late] = [first.tellTarget().token, second.tellTarget().token];
    const claimed = first.claimSubmission(early, target);
    expect(claimed?.message).toEndWith("\nUse the sample.");
    expect(second.claimSubmission(late, target)).toBeUndefined();

    acceptTell(record, target, "Then the empty case.");
    const stale = second.tellTarget().token;
    const { occurrence, launch } = target;
    logObservation(demo.folder, "tdd", { event: "prompt", by: "person", session: "thread", occurrence, launch });
    expect(second.claimSubmission(stale, target)).toBeUndefined();

    first.recordReceipt(claimed!.ref, { receipt: "failed", problem: "queue stopped" });
    const supervisor = { pane: "supervisor" };
    const reports = [demo.open().steps(), demo.open().steps()];
    const report = reports[0]!.claimTellReport(supervisor, claimed!.ref, "failed");
    expect(report).toMatchObject({ ref: claimed!.ref, outcome: "failed", choice: { ref: claimed!.ref } });
    expect(reports[1]!.claimTellReport(supervisor, claimed!.ref, "failed")).toBeUndefined();
    reports[0]!.finishTellReport(supervisor, report!, true);
    expect(reports[1]!.claimTellReport(supervisor, claimed!.ref, "failed")).toBeUndefined();
    expect(demo.open().steps().nextTellReport()).toBeUndefined();
  });

  test("a tell during a busy turn names that turn, and an authorized resend goes before later tells", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    observe(demo.folder, target, "prompt", "busy");
    acceptTell(record, target, "During the turn.");
    observe(demo.folder, target, "turn-end", "busy");
    acceptTell(record, target, "While idle.");
    expect(record.tellHistory("tdd").map((tell) => tell.target)).toEqual(["busy", undefined]);

    const first = claimSubmission(record, target)!;
    expect(first.message).toEndWith("During the turn.\n\nWhile idle.");
    const progress = record.progress("tdd");
    progress.recordReceipt(first.ref, { receipt: "failed", problem: "queue stopped" });
    progress.decideSubmission(first.ref, "resend");
    acceptTell(record, target, "Accepted after the decision.");
    const resent = claimSubmission(record, target)!;
    expect(resent.ref).not.toBe(first.ref);
    expect(resent.message).toEndWith("During the turn.\n\nWhile idle.");
    expect(claimSubmission(record, target)).toBeUndefined();
    observe(demo.folder, target, "prompt", "resent", resent.ref);
    observe(demo.folder, target, "turn-end", "resent");
    const last = claimSubmission(record, target)!;
    expect(last.message).toEndWith("]:\nAccepted after the decision.");
  });

  test("observations another process logs settle an attempt, and its launch is replayed only until then", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    const { occurrence } = target;
    const directory = join(demo.folder, "tell-a");
    logObservation(demo.folder, "tdd", {
      event: "launch",
      prompted: true,
      pane: PANE,
      directory,
      occurrence,
      launch: "a",
    });
    acceptTell(record, target, "Use the sample.");
    const { ref } = claimSubmission(record, target)!;
    record.progress("tdd").recordReceipt(ref, { receipt: "queued" });
    const launch = { launch: "a", directory, occurrence, session: "thread" };
    expect(record.progress("tdd").unendedLaunches()).toEqual([launch]);

    const hook = demo.open();
    observe(demo.folder, target, "prompt", "the-turn", ref);
    expect(hook.tellHistory("tdd")[0]).toMatchObject({ ref, turn: "the-turn", state: "turn started" });
    record.reload();
    expect(record.progress("tdd").unendedLaunches()).toEqual([{ ...launch, turn: "the-turn" }]);
    observe(demo.folder, target, "turn-end", "the-turn");
    expect(record.tellHistory("tdd")[0]).toMatchObject({ ref, state: "turn ended" });
    expect(record.progress("tdd").unendedLaunches()).toEqual([]);
    expect(demo.open().steps().nextTellReport()).toMatchObject({ ref, outcome: "turn-ended" });
  });

  test("a tell resumes the exited session whose resent attempt's turn the log ended before any runner reconciled it", () => {
    using demo = task();
    const record = demo.open();
    const { since } = record.takeRunner(PANE, () => null);
    const sessionMode = { mode: "interactive" as const, confirm: true };
    record.openStep("tdd", { harness: "claude", id: "abc" }, { pane: PANE, sessionMode });
    const occurrence = record.step("tdd")!.occurrence!;
    const target = { step: "tdd", occurrence, session: "abc", pane: PANE, since, launch: "a" };
    logObservation(demo.folder, "tdd", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    acceptTell(record, target, "Use the sample.");
    const { ref } = claimSubmission(record, target)!;
    const progress = record.progress("tdd");
    progress.recordReceipt(ref, { receipt: "uncertain" });
    progress.decideSubmission(ref, "resend");
    observe(demo.folder, target, "prompt", "the-turn", ref);
    logObservation(demo.folder, "tdd", { event: "delivery", session: "abc", occurrence, launch: "a" });
    observe(demo.folder, target, "turn-end", "the-turn");
    logObservation(demo.folder, "tdd", { event: "exit", code: 0, occurrence, launch: "a" });
    expect(demo.open().progress("tdd").tellTarget()).toMatchObject({ via: "resume", session: "abc" });
  });

  test("a replacement cannot change the conversation of a waiting tell", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    const replacement = demo.open();
    acceptTell(record, target, "Make the revision.");
    expect(() => replacement.progress("tdd").open({ harness: "claude", id: "another" }, { continuing: true })).toThrow(
      "recorded codex conversation",
    );
    expect(demo.open().step("tdd")).toMatchObject({
      session: { harness: "codex", id: "thread" },
      occurrence: target.occurrence,
      queuedTell: true,
    });
  });

  test.each(["resend", "dismiss"] as const)("a late observation wins the race with %s", (action) => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    acceptTell(record, target, "Use the sample.");
    const { ref } = claimSubmission(record, target)!;
    const progress = record.progress("tdd");
    progress.recordReceipt(ref, { receipt: "uncertain" });
    observe(demo.folder, target, "prompt", "the-turn", ref);
    progress.unendedLaunches();
    expect(() => progress.decideSubmission(ref, action)).toThrow("has since started turn");
    expect(record.tellHistory("tdd")[0]).toMatchObject({ turn: "the-turn", state: "turn started" });
    expect(record.tellHistory("tdd")[0]?.decision).toBeUndefined();
    observe(demo.folder, target, "turn-end", "the-turn");
    expect(() => progress.decideSubmission(ref, action)).toThrow("turn ended");
    expect(record.step("tdd")?.pendingTells).toBeUndefined();
  });

  test("an uncertainty wake in flight cannot acknowledge a later turn end", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    const supervisor = { pane: "supervisor" };
    record.recordSupervisor(supervisor.pane, () => null);
    acceptTell(record, target, "Keep these words.");
    const { ref } = claimSubmission(record, target)!;
    const progress = record.progress("tdd");
    const steps = record.steps();
    progress.recordReceipt(ref, { receipt: "uncertain" });
    const uncertain = steps.claimTellReport(supervisor, ref, "uncertain")!;
    steps.finishTellReport(supervisor, uncertain, true);
    observe(demo.folder, target, "prompt", "the-turn", ref);
    observe(demo.folder, target, "exit", "the-turn");
    expect(record.tellHistory("tdd")[0]).toMatchObject({ state: "turn end uncertain", turn: "the-turn" });
    expect(steps.nextTellReport()).toMatchObject({ ref, outcome: "turn-end-uncertain", decisionRef: `${ref}/2` });
    expect(() => progress.decideSubmission(ref, "resend")).toThrow(`The outstanding decision is ${ref}/2`);
    const missingEnd = steps.claimTellReport(supervisor, ref, "turn-end-uncertain")!;
    observe(demo.folder, target, "turn-end", "the-turn");
    steps.finishTellReport(supervisor, missingEnd, true);
    expect(steps.nextTellReport()).toMatchObject({ ref, outcome: "turn-ended" });
    expect(steps.claimTellReport(supervisor, ref, "uncertain")).toBeUndefined();
  });

  test("only the current supervisor and occurrence can own an outstanding choice", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    const [old, current, newer] = ["old", "new", "newer"].map((pane) => ({ pane }));
    const steps = record.steps();
    const progress = record.progress("tdd");
    acceptTell(record, target, "Review the sample.");
    const { ref } = claimSubmission(record, target)!;
    progress.recordReceipt(ref, { receipt: "failed" });
    record.recordSupervisor(old!.pane, () => null);
    const oldClaim = steps.claimTellReport(old!, ref, "failed")!;
    expect(oldClaim.choice?.ref).toBe(ref);
    steps.finishTellReport(old!, oldClaim, true);
    expect(steps.nextTellReport()).toBeUndefined();
    record.recordSupervisor(current!.pane, () => null);
    const newClaim = steps.claimTellReport(current!, ref, "failed")!;
    expect(newClaim.choice?.ref).toBe(ref);
    record.recordSupervisor(newer!.pane, () => null);
    steps.finishTellReport(current!, newClaim, true);
    expect(steps.nextTellReport()?.decisionRef).toBe(ref);
    const newerClaim = steps.claimTellReport(newer!, ref, "failed")!;
    expect(newerClaim.choice?.words).toEqual(["Review the sample."]);
    steps.finishTellReport(newer!, newerClaim, false);

    record.openStep("tdd", { harness: "codex", id: "fresh" }, { pane: PANE });
    expect(record.tellHistory("tdd")[0]).toMatchObject({ state: "failed" });
    expect(record.tellHistory("tdd")[0]?.decisionRef).toBeUndefined();
    observe(demo.folder, target, "prompt", "late-turn", ref);
    observe(demo.folder, target, "exit", "late-turn");
    expect(steps.nextTellReport()).toMatchObject({ ref, outcome: "turn-end-uncertain" });
    expect(steps.nextTellReport()?.decisionRef).toBeUndefined();
    const reopened = { ...target, session: "fresh", occurrence: record.step("tdd")!.occurrence!, launch: "b" };
    acceptTell(record, reopened, "Check the new occurrence.");
    const retry = claimSubmission(record, reopened)!;
    progress.recordReceipt(retry.ref, { receipt: "failed" });
    const question = steps.claimTellReport(newer!, retry.ref, "failed")!;
    steps.finishTellReport(newer!, question, true);
    const historical = steps.claimTellReport(newer!, ref, "turn-end-uncertain")!;
    expect(historical.choice).toBeUndefined();
    steps.finishTellReport(newer!, historical, true);
    expect(steps.nextTellReport()).toBeUndefined();
    expect(() => progress.decideSubmission(ref, "dismiss")).toThrow(
      `Tell attempt ${ref} belongs to a previous occurrence of tdd.`,
    );
  });

  test("the resend claim follows an original start observed after authorization", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "research");
    const progress = record.progress("research");
    acceptTell(record, target, "First.");
    const { ref } = claimSubmission(record, target)!;
    progress.recordReceipt(ref, { receipt: "uncertain", problem: "lost queue response" });
    const authorized = progress.decideSubmission(ref, "resend");
    acceptTell(record, target, "Second.");
    observe(demo.folder, target, "prompt", "original", ref);
    expect(claimSubmission(record, target)).toBeUndefined();
    expect(record.steps().nextTellReport()).toMatchObject({ outcome: "following", ref });
    expect(progress.decideSubmission(ref, "resend")).toBe(authorized);
    expect(record.tellHistory("research")[0]?.decision).toMatchObject({ action: "resend", following: true });
    expect(record.step("research")?.activeAttempt).toBe(ref);
    observe(demo.folder, target, "turn-end", "original");
    expect(claimSubmission(record, target)?.message).toEndWith("\nSecond.");
    expect(record.tellHistory("research")[0]).toMatchObject({ ref, turn: "original", state: "turn ended" });
    expect(record.steps().nextTellReport()).toMatchObject({ outcome: "turn-ended", ref });
  });

  test("queue uncertainty survives a replacement, and neither a different launch nor an unrelated stop releases it", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    const words = "Ask about the fixture.";
    expect(() => acceptTell(record, { ...target, since: "an earlier runner" }, words)).toThrow(
      "tdd changed. Check its status and try again.",
    );
    const id = acceptTell(record, target, words);
    const attempt = claimSubmission(record, target)!;
    expect(record.tellHistory("tdd")[0]).toMatchObject({ id, state: "uncertain" });
    expect(claimSubmission(record, target)).toBeUndefined();
    const progress = record.progress("tdd");
    progress.recordReceipt(attempt.ref, { receipt: "uncertain", problem: "queue stopped" });
    progress.recordReceipt(attempt.ref, { receipt: "failed", problem: "a later receipt" });
    expect(record.tellHistory("tdd")[0]).toMatchObject({ state: "uncertain", problem: "queue stopped" });
    expect(record.step("tdd")?.pendingTells).toBe(true);

    const submission = { occurrence: target.occurrence, session: "thread", message: attempt.message };
    expect(matchSubmission(demo.folder, "tdd", { ...submission, launch: "b" })).toBeUndefined();
    expect(matchSubmission(demo.folder, "tdd", { ...submission, launch: "a" })).toBe(attempt.ref);
    const replacement = demo.open();
    observe(demo.folder, target, "prompt", "the-turn", attempt.ref);
    observe(demo.folder, target, "turn-end", "another-turn");
    observe(demo.folder, { ...target, launch: "b" }, "turn-end", "the-turn");
    expect(replacement.step("tdd")?.pendingTells).toBe(true);

    observe(demo.folder, target, "turn-end", "the-turn");
    expect(() => replacement.progress("tdd").answer("done-stop")).toThrow("revision is missing");
    expect(replacement.tellHistory("tdd")[0]).toMatchObject({ id, text: words, state: "turn ended", turn: "the-turn" });
    expect(replacement.step("tdd")?.pendingTells).toBeUndefined();
    writeFileSync(join(demo.folder, "revision"), "");
    expect(replacement.progress("tdd").answer("done-stop")).toEqual({ deferred: false });
    expect(() => acceptTell(record, target, words)).toThrow("already been confirmed");

    finish(replacement, "tdd");
    replacement.openStep("tdd", { harness: "codex", id: "thread" }, { pane: PANE });
    record.reload();
    expect(() => acceptTell(record, target, words)).toThrow("tdd changed.");
    expect(claimSubmission(record, target)).toBeUndefined();
    expect(replacement.tellHistory("tdd")).toHaveLength(1);
    expect(replacement.step("tdd")?.pendingTells).toBeUndefined();
  });
});

/**
 * The tdd step of a fresh task, open in a supervised `harness` session whose
 * launch "a" reported its opening prompt for turn "t1", with that harness's
 * hooks run as the session's would be.
 */
function busyStep(harness: "claude" | "codex") {
  const demo = task();
  const record = demo.open();
  const { since } = record.takeRunner(PANE, () => null);
  const session = harness === "codex" ? "thread" : "s1";
  record.openStep("tdd", { harness, id: session }, { pane: PANE });
  const occurrence = record.step("tdd")!.occurrence!;
  const target: TellTarget = { step: "tdd", occurrence, session, pane: PANE, since, launch: "a" };
  logObservation(demo.folder, "tdd", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a", session });
  const env = {
    KEYLIGHT_HARNESS: harness,
    KEYLIGHT_TASK_FOLDER: demo.folder,
    KEYLIGHT_STEP: "tdd",
    KEYLIGHT_STEP_OCCURRENCE: occurrence,
    KEYLIGHT_STEP_LAUNCH: "a",
  };
  const named = harness === "codex" ? "turn_id" : "prompt_id";
  const tool = harness === "codex" ? "tool-end" : "tool-batch";
  const hook = (kind: string, turn: string, more: object = {}, hookEnv: object = env) => {
    const result = recordHook(kind, JSON.stringify({ session_id: session, [named]: turn, ...more }), {
      ...hookEnv,
    } as Record<string, string>);
    return result && typeof result === "object" ? result.output : undefined;
  };
  /** The context a tool hook in `turn` passes, if any. */
  const afterTool = (turn: string, more: object = {}, hookEnv: object = env) => {
    const output = hook(tool, turn, { tool_name: "Bash", tool_input: {}, ...more }, hookEnv);
    return output
      ? (JSON.parse(output) as { hookSpecificOutput: Record<string, string> }).hookSpecificOutput
      : undefined;
  };
  const sessionVar = harness === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID";
  const ack = async (ref: string) => {
    using _session = scopedEnv({
      ...env,
      CODEX_THREAD_ID: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
      [sessionVar]: session,
    });
    return await keylight("step", "ack", ref);
  };
  hook("prompt", "t1", { prompt: "Write the design." });
  record.recordSupervisor("supervisor", () => null);
  /** The step's tells, read as the supervisor's watch reads them, with the log folded in first. */
  const history = () => {
    const fresh = demo.open();
    fresh.steps().reconcile();
    return fresh.tellHistory("tdd");
  };
  /** Every report the supervisor has not heard, in order, each claimed and delivered. */
  const reports = () => {
    const heard: string[] = [];
    for (;;) {
      const steps = demo.open().steps();
      const next = steps.nextTellReport();
      if (!next) return heard;
      const claimed = steps.claimTellReport({ pane: "supervisor" }, next.ref, next.outcome)!;
      steps.finishTellReport({ pane: "supervisor" }, claimed, true);
      heard.push(`${next.tells.length}:${next.outcome}${next.turnOutcome ? `:${next.turnOutcome}` : ""}`);
    }
  };
  return {
    demo,
    record,
    target,
    env,
    hook,
    afterTool,
    ack,
    history,
    reports,
    [Symbol.dispose]: () => demo[Symbol.dispose](),
  };
}

describe.each(["claude", "codex"] as const)("a mid-turn tell to a busy %s turn", (harness) => {
  test("passes after a top-level tool call in its turn, and waits for acknowledgement before the next batch", async () => {
    using busy = busyStep(harness);
    const { record, target } = busy;
    acceptTell(record, target, "  Check the edge.\n");
    expect(busy.afterTool("t1", { agent_id: "helper" })).toBeUndefined();
    expect(busy.afterTool("t2")).toBeUndefined();
    expect(busy.afterTool("t1", {}, { ...busy.env, KEYLIGHT_STEP_LAUNCH: "b" })).toBeUndefined();
    expect(busy.afterTool("t1", { session_id: "other" })).toBeUndefined();

    const passed = busy.afterTool("t1")!;
    expect(passed.hookEventName).toBe(harness === "codex" ? "PostToolUse" : "PostToolBatch");
    const [first] = busy.history();
    const ref = first!.ref!;
    expect(first).toMatchObject({ state: "ack requested", hook: "tool", target: "t1" });
    expect(passed.additionalContext).toContain(`run \`keylight step ack ${ref}\``);
    expect(passed.additionalContext).toEndWith(
      `--- tell 1 of 1 · ${ref} ---\n  Check the edge.\n\n--- end of tell 1 of 1 · ${ref} ---`,
    );
    expect(busy.afterTool("t1")).toBeUndefined();
    expect(claimSubmission(record, target)).toBeUndefined();

    acceptTell(record, target, "And the empty case.");
    expect(busy.afterTool("t1")).toBeUndefined();
    expect(await busy.ack("feedface")).toMatchObject({ code: 1 });
    expect((await busy.ack(ref)).stdout).toBe(`Acknowledged tell attempt ${ref}. Follow its instructions now.\n`);
    expect((await busy.ack(ref)).stdout).toBe(`Tell attempt ${ref} is already acknowledged.\n`);
    expect(busy.history()[0]).toMatchObject({ state: "ack received", turn: "t1" });

    const next = busy.afterTool("t1")!;
    expect(next.additionalContext).toEndWith(
      "\nAnd the empty case.\n--- end of tell 1 of 1 · " + busy.history()[1]!.ref + " ---",
    );
    busy.hook("turn-end", "t1", { background_tasks: [] });
    const [acknowledged, unacknowledged] = busy.history();
    expect(acknowledged).toMatchObject({ state: "turn ended" });
    expect(unacknowledged).toMatchObject({ state: "uncertain", decisionRef: unacknowledged!.ref });
    expect((await busy.ack(unacknowledged!.ref!)).code).toBe(1);
  });

  test("continues a turn once at an eligible Stop, which ends neither the turn nor the step", async () => {
    using busy = busyStep(harness);
    const { record, target, demo } = busy;
    const stop = (more: object = {}) => {
      const output = busy.hook("turn-end", "t1", { background_tasks: [], stop_hook_active: false, ...more });
      return output ? JSON.parse(output) : undefined;
    };
    acceptTell(record, target, "Answer in one word.");
    const continued = stop();
    const [attempt] = busy.history();
    const context = harness === "codex" ? continued.reason : continued.hookSpecificOutput.additionalContext;
    if (harness === "codex") expect(continued.decision).toBe("block");
    else expect(continued.hookSpecificOutput.hookEventName).toBe("Stop");
    expect(context).toContain(`keylight step ack ${attempt!.ref}`);
    expect(attempt).toMatchObject({ hook: "stop", state: "ack requested" });
    const events = eventReader(demo.folder, "tdd");
    expect(events().map((event) => event.event)).toEqual(["launch", "prompt", "tell-continue"]);
    expect(record.progress("tdd").track({ sessionRunning: true }).state).toEqual({ is: "working" });

    expect((await busy.ack(attempt!.ref!)).code).toBe(0);
    acceptTell(record, target, "Too late for the continuation.");
    expect(stop()).toBeUndefined();
    expect(events().at(-1)).toMatchObject({ event: "turn-end" });
    expect(busy.history().map((tell) => tell.state)).toEqual(["turn ended", "waiting"]);
    expect(claimSubmission(record, target)?.message).toEndWith("]:\nToo late for the continuation.");

    using again = busyStep(harness);
    acceptTell(again.record, again.target, "Not after another hook's continuation.");
    expect(again.hook("turn-end", "t1", { background_tasks: [], stop_hook_active: true })).toBeUndefined();
    expect(again.history()[0]).toMatchObject({ state: "waiting" });
  });

  if (harness === "claude")
    test("reports an observed abort after acknowledgement as an interruption", async () => {
      using busy = busyStep(harness);
      acceptTell(busy.record, busy.target, "Stop and rethink.");
      busy.afterTool("t1");
      expect((await busy.ack(busy.history()[0]!.ref!)).code).toBe(0);
      recordHook(
        "tell-end",
        JSON.stringify({ session_id: "s1", turn_id: "native", prompt_id: "t1", outcome: "aborted" }),
        busy.env,
      );
      expect(busy.history()[0]).toMatchObject({ state: "turn ended", outcome: "aborted" });
      expect(busy.reports()).toEqual(["1:ack-received", "1:turn-ended:aborted"]);
    });

  if (harness === "codex")
    test("loses an acknowledged turn that Codex followed with another without its Stop", async () => {
      using busy = busyStep(harness);
      acceptTell(busy.record, busy.target, "Keep going.");
      busy.afterTool("t1");
      const ref = busy.history()[0]!.ref!;
      expect((await busy.ack(ref)).code).toBe(0);
      busy.hook("prompt", "t2", { prompt: "Escape, then something else." });
      expect(busy.history()[0]).toMatchObject({ state: "turn end uncertain", decisionRef: `${ref}/2` });
    });

  if (harness === "claude")
    test("leaves a Stop with background work running to end its turn", () => {
      using busy = busyStep(harness);
      acceptTell(busy.record, busy.target, "Wait for the helpers.");
      const background = [{ id: "a1", type: "subagent", status: "running" }];
      expect(busy.hook("turn-end", "t1", { background_tasks: background })).toBeUndefined();
      expect(busy.history()[0]).toMatchObject({ state: "waiting" });
    });

  test("follows several batches through their shared turn, and resends only the unacknowledged one", async () => {
    using busy = busyStep(harness);
    const { record, target } = busy;
    const refs: string[] = [];
    for (const words of ["A", "B", "C"]) {
      acceptTell(record, target, words);
      expect(busy.afterTool("t1")).toBeDefined();
      refs.push(busy.history().at(-1)!.ref!);
      if (words !== "C") expect((await busy.ack(refs.at(-1)!)).code).toBe(0);
    }
    expect(busy.reports()).toEqual(["1:ack-received", "1:ack-received"]);
    busy.hook("turn-end", "t1", { background_tasks: [] });
    expect(busy.history().map((tell) => tell.state)).toEqual(["turn ended", "turn ended", "uncertain"]);
    expect(busy.reports()).toEqual(["1:turn-ended", "1:turn-ended", "1:uncertain"]);
    expect(busy.history()[2]?.decisionRef).toBe(refs[2]);
    record.progress("tdd").decideSubmission(refs[2]!, "resend");
    const resent = claimSubmission(record, target)!;
    expect(resent.message).toBe(`A note from the user for this step [tell ${resent.ref}]:\nC`);
  });

  test("a late acknowledgement follows the original before a resend claim, and is refused after it", async () => {
    using busy = busyStep(harness);
    const { record, target, demo } = busy;
    const { occurrence } = target;
    const gap = () =>
      logObservation(demo.folder, "tdd", {
        event: "tell-gap",
        session: target.session,
        turn: "t1",
        occurrence,
        launch: "a",
      });
    acceptTell(record, target, "Passed before the gap.");
    busy.afterTool("t1");
    const [first] = busy.history();
    gap();
    expect(busy.history()[0]).toMatchObject({ state: "uncertain", decisionRef: first!.ref });
    record.progress("tdd").decideSubmission(first!.ref!, "resend");
    expect((await busy.ack(first!.ref!)).code).toBe(0);
    expect(busy.history()[0]).toMatchObject({ state: "ack received", decision: { action: "resend", following: true } });
    expect(claimSubmission(record, target)).toBeUndefined();
    busy.hook("turn-end", "t1", { background_tasks: [] });
    expect(busy.reports()).toEqual(["1:ack-received", "1:turn-ended"]);

    using later = busyStep(harness);
    acceptTell(later.record, later.target, "Passed, then resent.");
    later.afterTool("t1");
    const [passed] = later.history();
    logObservation(later.demo.folder, "tdd", {
      event: "tell-gap",
      session: later.target.session,
      turn: "t1",
      occurrence: later.target.occurrence,
      launch: "a",
    });
    later.record.progress("tdd").decideSubmission(passed!.ref!, "resend");
    later.hook("turn-end", "t1", { background_tasks: [] });
    const resent = claimSubmission(later.record, later.target)!;
    expect(resent.message).toEndWith("]:\nPassed, then resent.");
    later.hook("prompt", "t2", { prompt: "Carry on." });
    expect((await later.ack(passed!.ref!)).code).toBe(1);
    expect(later.history()[0]?.attempts?.map((attempt) => attempt.ref)).toEqual([passed!.ref!, resent.ref]);
  });

  test("a dismissed attempt stops holding later tells back", () => {
    using busy = busyStep(harness);
    const { record, target } = busy;
    acceptTell(record, target, "Never acknowledged.");
    busy.afterTool("t1");
    busy.hook("turn-end", "t1", { background_tasks: [] });
    acceptTell(record, target, "Accepted after it.");
    expect(claimSubmission(record, target)).toBeUndefined();
    record.progress("tdd").decideSubmission(busy.history()[0]!.ref!, "dismiss");
    expect(claimSubmission(record, target)?.message).toEndWith("]:\nAccepted after it.");
  });

  test("stays waiting for idle submission when the turn is unproven or the batch would not arrive whole", () => {
    using busy = busyStep(harness);
    const { record, target, demo } = busy;
    busy.hook("turn-end", "t1", { background_tasks: [] });
    acceptTell(record, target, "Accepted while idle.");
    busy.hook("prompt", "t2", { prompt: "Carry on." });
    expect(busy.afterTool("t2")).toBeUndefined();
    expect(busy.history()[0]).toMatchObject({ state: "waiting" });
    expect(claimSubmission(record, target)?.message).toEndWith("]:\nAccepted while idle.");

    using oversized = busyStep(harness);
    acceptTell(oversized.record, oversized.target, "x".repeat(10_001));
    acceptTell(oversized.record, oversized.target, "Behind it.");
    expect(oversized.afterTool("t1")).toBeUndefined();
    expect(oversized.history().map((tell) => tell.state)).toEqual(["waiting", "waiting"]);
    expect(demo.folder).not.toBe(oversized.demo.folder);
  });
});

describe("a runner starting on a step another runner left", () => {
  test("launches, resumes the session the person sent back, or waits on a delivery that needs no session", () => {
    using demo = task();
    const record = demo.open();
    const progress = record.progress("research");
    expect(progress.recover({ fresh: false })).toEqual({ continuing: false, do: "launch" });

    const target = supervisedStep(record, "research");
    const { occurrence } = target;
    expect(progress.recover({ fresh: true })).toEqual({ continuing: false, do: "launch" });
    expect(progress.recover({ fresh: false })).toEqual({ continuing: true, do: "launch" });

    logObservation(demo.folder, "research", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    logObservation(demo.folder, "research", {
      event: "prompt",
      by: "person",
      session: "thread",
      occurrence,
      launch: "a",
    });
    demo.open().progress("research").answer("open");
    expect(progress.recover({ fresh: false, resumeId: "thread" })).toEqual({
      continuing: true,
      do: "resume",
      session: "thread",
      carrying: "sent-back",
    });

    // Only what the log shows after the sending back counts, by timestamp.
    Bun.sleepSync(2);
    observe(demo.folder, target, "prompt", "t1");
    logObservation(demo.folder, "research", { event: "delivery", session: "thread", occurrence, launch: "a" });
    observe(demo.folder, target, "turn-end", "t1");
    const held = record.progress("research").holdTarget();
    record.progress("research").hold(held.token, true);
    expect(progress.recover({ fresh: false })).toEqual({
      continuing: true,
      do: "wait",
      session: { harness: "codex", id: "thread" },
    });
  });

  test("loses the gone runner's unended attempts once its log is read", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    acceptTell(record, target, "Use the sample.");
    const { ref } = claimSubmission(record, target)!;
    observe(demo.folder, target, "prompt", "the-turn", ref);
    demo.open().progress("tdd").recover({ fresh: false });
    expect(demo.open().tellHistory("tdd")[0]).toMatchObject({ ref, turn: "the-turn" });
    const stored = JSON.parse(readFileSync(join(demo.folder, ".keylight.json"), "utf8"));
    expect(stored.tellAttempts[0]).toMatchObject({ ref, lostLaunch: true });
  });
});

describe("a runner's steps", () => {
  test("keep the workflow they began with when another process retargets the record", () => {
    using demo = task();
    const runner = demo.open();
    supervisedStep(runner, "research");
    expect(runner.progress("research").track({ sessionRunning: true }).do).toBe("wait");
    demo.open().retarget({ workflow: "one" }, loadSettings(demo.configDir));
    expect(runner.progress("research").track({ sessionRunning: true }).do).toBe("wait");
  });
});

describe("a step's questions", () => {
  test("answer from the record and the state its runner cached, not from the log", () => {
    using demo = task();
    const record = demo.open();
    const research = record.progress("research");
    expect(research.status()).toEqual({ is: "done", changedAt: expect.any(String) });
    expect(research.session()).toBeUndefined();
    expect(research.condition()).toBeNull();

    const { since } = record.takeRunner(PANE, () => null);
    const sessionMode = { mode: "interactive" as const, confirm: false };
    const occurrence = record.openStep("research", { harness: "codex", id: "thread" }, { pane: PANE, sessionMode });
    expect(research.status()).toMatchObject({ is: "open" });
    expect(research.session()).toEqual({ harness: "codex", id: "thread", sessionMode });
    expect(research.condition()).toEqual({ key: "research:working", is: "working" });
    logObservation(demo.folder, "research", { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    logObservation(demo.folder, "research", { event: "delivery", session: "thread", occurrence, launch: "a" });
    expect(research.condition()).toEqual({ key: "research:working", is: "working" });
    expect(research.facts()).toEqual({ tells: [] });

    const at = "2026-12-01T10:00:00.000Z";
    record.recordState("research", { is: "delivered", at });
    expect(research.condition()).toEqual({ key: `research:delivered:${at}`, is: "confirmation", deliveredAt: at });
    expect(research.facts()).toEqual({ state: "delivered", tells: [] });
    record.recordState("research", { is: "problem", problem: "it broke" });
    expect(research.condition()).toEqual({ key: `research:problem:${since}`, is: "problem", problem: "it broke" });
    expect(research.facts()).toEqual({ state: "problem", problem: "it broke", tells: [] });

    const tdd = record.progress("tdd");
    record.openStep("tdd", { harness: "claude", id: "abc" }, { sessionMode });
    writeFileSync(join(demo.folder, "revision"), "");
    expect(tdd.answer("done")).toEqual({ deferred: false });
    finish(record, "tdd");
    expect(tdd.status()).toMatchObject({ is: "done", confirmed: "done" });
    expect(tdd.session()).toEqual({ harness: "claude", id: "abc" });
    expect(tdd.condition()).toBeNull();
  });

  test("answer from this process's snapshot, which a step concluded since leaves for the reader to notice", () => {
    using demo = task();
    const record = demo.open();
    const target = supervisedStep(record, "tdd");
    acceptTell(record, target, "Use the sample.");
    const { ref } = claimSubmission(record, target)!;
    observe(demo.folder, target, "prompt", "the-turn", ref);
    observe(demo.folder, target, "turn-end", "the-turn");
    const runner = demo.open();
    writeFileSync(join(demo.folder, "revision"), "");
    expect(runner.progress("tdd").answer("done")).toEqual({ deferred: false });
    finish(runner, "tdd");

    const tdd = record.progress("tdd");
    expect(tdd.status()).toMatchObject({ is: "open" });
    expect(tdd.condition()).toEqual({ key: "tdd:working", is: "working" });
    expect(tdd.facts().tells[0]).toMatchObject({ ref, state: "uncertain" });
    expect(record.changedSince()).toBe(true);
  });

  test("the next permission prompt is the earliest unreported one across opened steps, from its launch's occurrence", () => {
    using demo = task();
    const record = demo.open();
    const steps = record.steps();
    const launch = ({ step, occurrence }: TellTarget) =>
      logObservation(demo.folder, step, { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a" });
    const prompt = (step: string, id: string, occurrence: string) => {
      Bun.sleepSync(2);
      logObservation(demo.folder, step, { event: "permission-prompt", id, occurrence, launch: "a" });
    };
    const research = supervisedStep(record, "research");
    launch(research);
    prompt("research", "r1", research.occurrence);
    expect(steps.nextPermissionPrompt({})).toEqual({ step: "research", id: "r1", at: expect.any(String), pane: PANE });

    record.finishStep("research");
    const tdd = supervisedStep(record, "tdd");
    launch(tdd);
    prompt("tdd", "d1", tdd.occurrence);
    prompt("research", "r2", research.occurrence);
    expect(steps.nextPermissionPrompt({})).toMatchObject({ step: "research", id: "r1" });
    expect(steps.nextPermissionPrompt({ research: "r1" })).toMatchObject({ step: "tdd", id: "d1" });
    expect(steps.nextPermissionPrompt({ research: "r1", tdd: "d1" })).toMatchObject({ step: "research", id: "r2" });
    expect(steps.nextPermissionPrompt({ research: "r2", tdd: "d1" })).toBeUndefined();

    prompt("tdd", "stale", "an earlier occurrence");
    expect(steps.nextPermissionPrompt({ research: "r2", tdd: "d1" })).toBeUndefined();
  });
});
