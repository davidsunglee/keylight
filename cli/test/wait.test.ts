// What a task needs from its supervisor, and `keylight task wait`, run in
// this process against a record the test writes, with no runner running.

import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { awaitRound } from "../../plugin/skills/review-loop/scripts/drive-round";
import { loadSettings } from "../settings";
import type { LiveTellTarget, StepState } from "../step-progress";
import { taskCondition } from "../wait";
import { done, type RecordWithSteps, readRecord, statusFacts, writeRecord, writeWorkflows } from "./run-support";
import { BOUNDARY, LAUNCH, REVIEWED_STEP, reviewedStep } from "./step-progress-support";
import { stillPending } from "./supervised-support";
import {
  appendEvent,
  eventually,
  fakeHarness,
  fakeRex,
  keylight,
  scopedEnv,
  spawnKeylight,
  type TempRepo,
  tempRepo,
} from "./support";

const TWO =
  "defaults: { workflow: two }\nworkflows:\n  two: { description: A test workflow., steps: [research, tdd] }\n";
const SUPERVISOR = "block:me";

/** Holds the step for its runner's pane, as `keylight step hold` does once Rex finds the pane alive. */
function hold(record: RecordWithSteps, name: string) {
  const step = record.progress(name);
  const { token, pane } = step.holdTarget();
  return step.hold(token, pane !== undefined);
}

/** Accepts a tell for the live session `target`, as `keylight step tell` does once its harness is ready. */
function acceptTell(record: RecordWithSteps, target: LiveTellTarget, words: string) {
  const step = record.progress(target.step);
  const route = step.resolveTellRoute();
  if (route.via !== "live") throw new Error(`${target.step} would resume`);
  return step.acceptTell(route.token, words, target);
}

/** Claims the waiting tells for `target`, as the runner does once the session is idle. */
function claimSubmission(record: RecordWithSteps, target: LiveTellTarget) {
  const step = record.progress(target.step);
  return step.claimSubmission(step.resolveTellRoute().token, target);
}

function conditionOf(repo: TempRepo, alive: (pane: string) => boolean) {
  const record = readRecord(repo);
  const settings = loadSettings(repo.configDir);
  return taskCondition("demo", record, record.resolved(settings), settings, alive);
}

describe("what a task needs", () => {
  test("a finished workflow, and an open step by its state while its runner's pane is alive", () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, done("research", "tdd"), { workflow: "two" });
    expect(conditionOf(repo, () => true)).toEqual({ key: "finished:two", line: "demo: the two workflow is finished." });

    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner("block:runner", () => null);
    record.openStep("research", { harness: "claude" });
    expect(conditionOf(repo, () => true)).toEqual({
      key: "research:working",
      line: "research is working in pane block:runner.",
    });
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" });
    expect(conditionOf(repo, () => true)).toEqual({
      key: "tdd:working",
      line: "tdd is open in pane block:runner for the person to work in.",
    });
    record.recordState("tdd", { is: "delivered", at: "2026-12-01T10:00:00.000Z" });
    expect(conditionOf(repo, () => true)).toEqual({
      key: "tdd:delivered:2026-12-01T10:00:00.000Z",
      line: "tdd is delivered and awaits the person's confirmation.",
      next: "keylight step answer --task demo <done | done-stop | open>",
    });
    writeFileSync(join(repo.folder("demo"), "03-tdd-demo.md"), "");
    expect(conditionOf(repo, () => true)?.line).toBe(
      "tdd is delivered and awaits the person's confirmation: 03-tdd-demo.md.",
    );
  });

  test("a held, stalled, unstarted or asking step, and an interactive one waiting in its pane", () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner("block:runner", () => null);
    record.openStep("research", { harness: "claude" }, { pane: "block:runner" });
    const condition = (state: StepState) => {
      record.recordState("research", state);
      return conditionOf(repo, () => true);
    };
    hold(record, "research");
    const heldAt = record.step("research")?.heldAt;
    expect(condition({ is: "held", delivered: false })).toEqual({
      key: `research:held:${heldAt}`,
      line: "research is held in pane block:runner.",
      next: "keylight step release --task demo research",
    });
    expect(condition({ is: "held", delivered: true })).toMatchObject({
      key: `research:held:${heldAt}:delivered`,
      line: "research is held in pane block:runner and has delivered.",
    });
    expect(condition({ is: "stalled" })).toMatchObject({
      key: "research:stalled",
      next: "keylight step answer --task demo done",
    });
    expect(condition({ is: "not-started" })).toMatchObject({ key: "research:not-started" });
    expect(condition({ is: "permission", request: "Bash·1" })).toEqual({
      key: "research:permission:Bash·1",
      line: "research waits at a permission prompt in pane block:runner.",
      permissionPrompt: { step: "research", id: "Bash·1", pane: "block:runner" },
    });
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" }, { pane: "block:runner" });
    record.recordState("tdd", { is: "waiting" });
    expect(conditionOf(repo, () => true)).toEqual({
      key: "tdd:waiting",
      line: "tdd is open in pane block:runner for the person to work in.",
    });
  });

  test("a new hold or permission request changes the condition key", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner("block:runner", () => null);
    record.openStep("research", { harness: "claude" }, { pane: "block:runner" });
    const key = (state: StepState) => {
      record.recordState("research", state);
      return conditionOf(repo, () => true)?.key;
    };
    const setHold = (held: boolean) => (held ? hold(record, "research") : record.progress("research").release());
    setHold(true);
    const held = key({ is: "held", delivered: false });
    key({ is: "permission", request: "Bash·1" });
    expect(key({ is: "held", delivered: false })).toBe(held);
    setHold(false);
    await Bun.sleep(2);
    setHold(true);
    expect(key({ is: "held", delivered: false })).not.toBe(held);

    const asking = key({ is: "permission", request: "Bash·1" });
    expect(key({ is: "permission", request: "Bash·2" })).not.toBe(asking);
  });

  test("a working step whose native reviewer's pane asks to trust the checkout, until the reviewer starts", () => {
    using fx = reviewedStep();
    const settings = loadSettings(fx.demo.configDir);
    const condition = () => taskCondition("demo", fx.record, fx.record.resolved(settings), settings, () => true);
    const ref = { boundary: BOUNDARY, reviewNumber: 1, launchId: LAUNCH };
    const asking =
      "in pane block:reviewer is asking to trust /checkout. The person answers it there, and the round goes on once the reviewer starts.";
    expect(condition()?.key).toBe(`${REVIEWED_STEP}:working`);

    fx.reviews.lifecycle.recordProcess(ref, { askingTrust: "/checkout" });
    expect(condition()).toEqual({
      key: `${REVIEWED_STEP}:reviewer-trust:1:1`,
      line: `${REVIEWED_STEP}'s ${BOUNDARY} reviewer ${asking}`,
    });
    expect(fx.step.facts().reviews).toEqual([
      expect.objectContaining({ state: "awaiting trust", trust: "/checkout", pane: "block:reviewer" }),
    ]);
    expect(awaitRound(fx.review())).toEqual({ waiting: `The reviewer ${asking}` });

    fx.reviews.lifecycle.recordProcess(ref, { askingTrust: null });
    expect(condition()?.key).toBe(`${REVIEWED_STEP}:working`);
    expect(fx.step.facts().reviews).toEqual([expect.objectContaining({ state: "reviewing" })]);
    expect(fx.step.facts().reviews?.[0]).not.toHaveProperty("trust");
  });

  test("an open step whose pane is gone, a stop, and a hand-off under way", () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, { research: { status: "open" } }, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner("block:runner", () => null);
    expect(conditionOf(repo, () => false)).toEqual({
      key: "research:no-pane",
      line: "research is open, and no runner is running it.",
      next: "keylight step open --task demo",
    });
    record.recordState("research", { is: "problem", problem: "the session exited with status 3" });
    expect(conditionOf(repo, () => false)).toEqual({
      key: `research:problem:${record.runner?.since}`,
      line: "research stopped at a problem: the session exited with status 3.",
      next: "keylight step open --task demo",
    });

    record.finishStep("research");
    expect(conditionOf(repo, () => true)).toBeNull();
    expect(conditionOf(repo, () => false)).toEqual({
      key: "stopped-before:tdd",
      line: "Stopped before tdd.",
      next: "keylight step open",
    });
    record.takeRunner(undefined, () => null);
    expect(conditionOf(repo, () => false)).toBeNull();
    record.recordStop("tdd could not start: no pane could be opened: rex: the window is gone");
    expect(conditionOf(repo, () => false)?.line).toBe(
      "Stopped before tdd: tdd could not start: no pane could be opened: rex: the window is gone.",
    );
  });

  test("an open step whose pane is being opened again, and one whose pane could not be", () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, { research: { status: "open" } }, { workflow: "two" });
    const record = readRecord(repo);
    record.recordState("research", { is: "problem", problem: "the session exited with status 3" });
    record.takeRunner(undefined, () => null);
    expect(conditionOf(repo, () => false)).toBeNull();

    record.recordStop("research could not start: no pane could be opened: rex: the window is gone");
    expect(conditionOf(repo, () => false)).toEqual({
      key: `stopped-before:research:${record.stoppedAt}`,
      line: "Stopped before research: research could not start: no pane could be opened: rex: the window is gone.",
      next: "keylight step open",
    });
  });

  test("an open step whose replacement runner is live and has yet to open it again", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, { research: { status: "open" } }, { workflow: "two" });
    const record = readRecord(repo);
    record.recordState("research", { is: "problem", problem: "the session exited with status 3" });
    await Bun.sleep(2);
    record.takeRunner("block:replacement", () => null);
    expect(conditionOf(repo, () => true)).toBeNull();

    record.openStep("research", { harness: "claude" });
    expect(conditionOf(repo, () => true)?.key).toBe("research:working");
  });
});

describe.serial("keylight task wait", () => {
  /** A task whose research step runs in a live pane, supervised from this process's pane. */
  function supervisedTask(repo: TempRepo, rex: ReturnType<typeof fakeRex>): RecordWithSteps {
    writeWorkflows(repo, TWO);
    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    const pane = rex.standIn();
    record.takeRunner(pane, () => null);
    record.openStep("research", { harness: "claude" }, { pane });
    record.recordSupervisor(SUPERVISOR, () => null);
    return record;
  }

  function inSupervisor(env: Record<string, string | undefined> = {}) {
    return scopedEnv({
      REX_BLOCK: SUPERVISOR,
      KEYLIGHT_WAIT_SCALE: "0.2",
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: undefined,
      ...env,
    });
  }

  test("reports a condition once, passes over a step that picks up again, and reports what is new", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor({ CLAUDE_CODE_SESSION_ID: "supervisor-session" });
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;

    expect(await keylight("task", "wait")).toEqual({
      code: 0,
      stdout: `research is working in pane ${runner}.\n`,
      stderr: "",
    });
    expect(readRecord(repo).supervisor).toEqual({ pane: SUPERVISOR, told: "research:working" });
    // A step whose reviewer was reported asking to be trusted is news once it works again.
    record.recordTold(SUPERVISOR, "research:reviewer-trust:1:1");
    expect((await keylight("task", "wait")).stdout).toBe(`research is working in pane ${runner}.\n`);

    const waiting = keylight("task", "wait");
    expect(await stillPending(waiting)).toBe(true);
    record.recordState("research", { is: "problem", problem: "it failed" });
    expect((await waiting).stdout).toBe(
      "research stopped at a problem: it failed.\nNext:  keylight step open --task demo\n",
    );

    const quiet = keylight("task", "wait");
    record.recordState("research", { is: "working" });
    expect(await stillPending(quiet)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("research:working");
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" }, { pane: runner });
    expect((await quiet).stdout).toBe(`tdd is open in pane ${runner} for the person to work in.\n`);

    const idle = keylight("task", "wait");
    record.recordState("tdd", { is: "waiting" });
    expect(await stillPending(idle)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("tdd:waiting");
    appendEvent(repo.folder("demo"), "tdd", { event: "launch", prompted: true, pane: runner });
    appendEvent(repo.folder("demo"), "tdd", { event: "permission-prompt", id: "prompt-1" });
    expect((await idle).stdout).toBe(
      `tdd had a confirmed permission prompt. Check pane ${runner} if it is still open.\n`,
    );
  });

  test("reports each confirmation after other work completes or the step's session changes", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const folder = repo.folder("demo");
    const firstPane = record.runner?.pane;
    const occurrence = record.step("research")?.occurrence;
    appendEvent(folder, "research", { event: "launch", prompted: true, pane: firstPane, occurrence });
    appendEvent(folder, "research", { event: "permission-prompt", id: "first", occurrence });
    appendEvent(folder, "research", { event: "permission-prompt", id: "second", occurrence });
    appendEvent(folder, "research", { event: "tool-end", request: "unrelated", occurrence });
    appendEvent(folder, "research", { event: "turn-end", background: 0, occurrence });
    appendEvent(folder, "research", { event: "launch", prompted: true, pane: "block:new", occurrence: "rerun" });
    appendEvent(folder, "research", { event: "permission-prompt", id: "from the old occurrence", occurrence });
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" }, { pane: firstPane });

    const alert = `research had a confirmed permission prompt. Check pane ${firstPane} if it is still open.\n`;
    expect((await keylight("task", "wait")).stdout).toBe(alert);
    expect(readRecord(repo).permissionReports).toEqual({ research: "first" });
    expect((await keylight("task", "wait")).stdout).toBe(alert);
    expect(readRecord(repo).permissionReports).toEqual({ research: "second" });
    expect((await keylight("task", "wait")).stdout).toBe(
      `tdd is open in pane ${firstPane} for the person to work in.\n`,
    );
  });

  test("reports failures from successive attempts without polling in between", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;
    record.recordState("research", { is: "problem", problem: "the session exited without delivering" });
    expect((await keylight("task", "wait")).stdout).toContain("the session exited without delivering.");

    record.takeRunner(runner, () => null);
    record.recordState("research", { is: "problem", problem: "the session exited with status 7" });
    record.releaseRunner(runner!);
    expect((await keylight("task", "wait")).stdout).toContain("the session exited with status 7.");

    record.recordStop("startup failed");
    expect((await keylight("task", "wait")).stdout).toContain("Stopped before research: startup failed.");
    record.recordStop("startup failed again");
    expect((await keylight("task", "wait")).stdout).toContain("Stopped before research: startup failed again.");
  }, 15_000);

  test("a replacement supervisor hears an existing live permission prompt once", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;
    appendEvent(repo.folder("demo"), "research", { event: "launch", prompted: true, pane: runner });
    appendEvent(repo.folder("demo"), "research", { event: "permission-prompt", id: "ask" });
    record.recordState("research", { is: "permission", request: "ask" });
    const alert = `research had a confirmed permission prompt. Check pane ${runner} if it is still open.\n`;
    expect((await keylight("task", "wait")).stdout).toBe(alert);

    record.recordSupervisor("block:replacement", () => null);
    using _replacement = scopedEnv({ REX_BLOCK: "block:replacement" });
    expect((await keylight("task", "wait")).stdout).toBe(alert);
    const next = keylight("task", "wait");
    expect(await stillPending(next)).toBe(true);
    record.recordState("research", { is: "problem", problem: "it failed" });
    expect((await next).stdout).toBe(
      "research stopped at a problem: it failed.\nNext:  keylight step open --task demo\n",
    );
  });

  test("a new session in the same pane reattaches as a new supervisor", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor({ CLAUDE_CODE_SESSION_ID: "first-supervisor" });
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;
    appendEvent(repo.folder("demo"), "research", { event: "launch", prompted: true, pane: runner });
    appendEvent(repo.folder("demo"), "research", { event: "permission-prompt", id: "ask" });
    record.recordState("research", { is: "permission", request: "ask" });
    expect((await keylight("step", "open")).stdout).toContain("This pane supervises it.");
    const alert = `research had a confirmed permission prompt. Check pane ${runner} if it is still open.\n`;
    expect((await keylight("task", "wait")).stdout).toBe(alert);

    using _replacement = scopedEnv({ CLAUDE_CODE_SESSION_ID: "next-supervisor" });
    expect((await keylight("step", "open")).stdout).toContain("This pane supervises it.");
    expect(readRecord(repo).supervisor?.session).toBe("claude:next-supervisor");
    expect((await keylight("task", "wait")).stdout).toBe(alert);
  }, 15_000);

  test("the same supervisor session keeps its acknowledgments when it moves to a new pane", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor({ CLAUDE_CODE_SESSION_ID: "moving-supervisor" });
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;
    expect((await keylight("step", "open")).stdout).toContain("This pane supervises it.");
    expect((await keylight("task", "wait")).stdout).toContain("research is working");
    appendEvent(repo.folder("demo"), "research", { event: "launch", prompted: true, pane: runner });
    appendEvent(repo.folder("demo"), "research", { event: "permission-prompt", id: "ask" });
    record.recordState("research", { is: "permission", request: "ask" });
    expect((await keylight("task", "wait")).stdout).toContain("research had a confirmed permission prompt.");

    using _replacement = scopedEnv({ REX_BLOCK: "block:replacement" });
    expect((await keylight("step", "open")).stdout).toContain("This pane supervises it.");
    expect(readRecord(repo).supervisor).toEqual({
      pane: "block:replacement",
      session: "claude:moving-supervisor",
      told: "research:working",
      permissionReports: { research: "ask" },
    });
    const abort = new AbortController();
    const waiting = spawnKeylight(["task", "wait"], { signal: abort.signal });
    try {
      expect(await stillPending(waiting)).toBe(true);
      record.recordState("research", { is: "problem", problem: "it failed" });
      expect((await waiting).stdout).toContain("research stopped at a problem:");
    } finally {
      abort.abort();
      await Promise.allSettled([waiting]);
    }
  }, 15_000);

  test.each(["resend", "dismiss", "stop before decision", "stop before resend claim"] as const)(
    "the qualified missing-end decision survives old retries and late evidence: %s",
    async (scenario) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using rex = fakeRex(repo.home);
      using _pane = inSupervisor();
      const record = supervisedTask(repo, rex);
      const step = "research";
      const session = "step-thread";
      const { pane, since } = record.runner!;
      const occurrence = record.step(step)!.occurrence!;
      const target = { step, pane: pane!, since, occurrence, launch: "first", session };
      record.progress(step).recordSession(session, occurrence);
      const words = ["Check the fixture.", "Also cover the empty case."];
      const ids = words.map((text) => acceptTell(record, target, text));
      const { ref } = claimSubmission(record, target)!;
      const qualified = `${ref}/2`;
      const decide = (ref: string, action: string) =>
        keylight("step", "tell", step, `--${action}`, ref, "--task", "demo");
      record.progress(step).recordReceipt(ref, { receipt: "uncertain" });
      expect((await decide(qualified, "resend")).stderr).toContain(`The outstanding decision is ${ref}.`);
      expect((await keylight("task", "wait")).stdout).toContain(`dismiss tell attempt ${ref}.`);
      const first = await decide(ref, "resend");
      expect(first.code).toBe(0);
      const turn = { launch: target.launch, occurrence, session, turn: "native-turn" };
      appendEvent(record.folder, step, { event: "prompt", ...turn, ref, by: "harness" });
      expect(claimSubmission(record, target)).toBeUndefined();
      expect((await keylight("task", "wait")).stdout).toContain("Following that turn");
      expect((await decide(qualified, "dismiss")).stderr).toContain("no outstanding decision");
      appendEvent(record.folder, step, { event: "exit", ...turn, code: 1 });
      const report = (await keylight("task", "wait")).stdout;
      for (const value of [qualified, turn.turn, ...words, ...ids]) expect(report).toContain(value);
      expect((await statusFacts()).steps[0].tells[0]).toMatchObject({
        ref,
        decisionRef: qualified,
        state: "turn end uncertain",
      });
      expect(await decide(ref, "resend")).toEqual(first);
      expect((await decide(ref, "dismiss")).stderr).toContain("already has a resend decision");
      expect(claimSubmission(record, target)).toBeUndefined();
      const stop = () => appendEvent(record.folder, step, { event: "turn-end", ...turn, background: 0 });
      if (scenario === "stop before decision") {
        stop();
        expect((await decide(qualified, "dismiss")).stderr).toContain("turn ended");
        expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
        expect(readRecord(repo).step(step)?.pendingTells).toBeUndefined();
        return;
      }
      const action = scenario === "dismiss" ? "dismiss" : "resend";
      const second = await decide(qualified, action);
      expect(second.code).toBe(0);
      expect(second.stdout).toContain(qualified);
      expect(await decide(qualified, action)).toEqual(second);
      expect((await decide(qualified, action === "resend" ? "dismiss" : "resend")).stderr).toContain(
        `already has a ${action} decision`,
      );
      if (scenario === "stop before resend claim") stop();
      const retry = claimSubmission(record, { ...target, launch: "replacement" });
      if (scenario === "resend") {
        expect(retry?.ref).not.toBe(ref);
        expect(retry?.message).toBe(`A note from the user for this step [tell ${retry?.ref}]:\n${words.join("\n\n")}`);
      } else {
        expect(retry).toBeUndefined();
        expect(record.step(step)?.pendingTells).toBeUndefined();
      }
      if (scenario !== "stop before resend claim") stop();
      expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
      expect(await decide(ref, "resend")).toEqual(first);
      expect(await decide(qualified, action)).toEqual(second);
      const tell = (await statusFacts()).steps[0].tells[0];
      expect(tell.attempts?.[0] ?? tell).toMatchObject({
        ref,
        state: "turn ended",
        decision: { action: "resend", following: true },
        turnEndDecision: { ref: qualified, action, ...(retry && { resendRef: retry.ref }) },
      });
      expect(readRecord(repo).step(step)?.activeAttempt).toBe(retry?.ref);
    },
  );

  test("a grouped report survives hand-off, a failed wake and a waiter dying before acknowledgment", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using harness = fakeHarness();
    using _pane = inSupervisor({ CODEX_THREAD_ID: "old-thread" });
    const record = supervisedTask(repo, rex);
    const runner = record.runner!;
    const pane = runner.pane!;
    record.progress("research").recordSession("step-thread", record.step("research")!.occurrence);
    const target = {
      step: "research",
      occurrence: record.step("research")!.occurrence!,
      launch: "launch",
      pane,
      since: runner.since,
      session: "step-thread",
    };
    const ids = ["First.", "Second."].map((word) => acceptTell(record, target, word));
    const { ref } = claimSubmission(record, target)!;
    const turn = { launch: target.launch, occurrence: target.occurrence, session: target.session, turn: "tell-turn" };
    appendEvent(repo.folder("demo"), "research", { ...turn, event: "prompt", ref, by: "harness" });
    appendEvent(repo.folder("demo"), "research", { ...turn, event: "turn-end", background: 0 });
    const at = new Date().toISOString();
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" }, { pane });
    record.recordState("tdd", { is: "delivered", at });
    appendEvent(repo.folder("demo"), "tdd", { event: "permission-prompt", id: "also-waiting" });

    harness.plan({
      queue: [
        { exit: 1 },
        { session: [{ awaitCue: "returned" }, { exit: 0 }] },
        { session: [{ awaitCue: "acknowledge" }, { exit: 0 }] },
      ],
    });
    const failed = await keylight("task", "wait");
    expect(failed.code).toBe(1);
    for (const id of [ref, ...ids]) expect(failed.stdout).toContain(id);
    record.recordSupervisor("block:next", () => null, "codex:new-thread");
    using _next = scopedEnv({ REX_BLOCK: "block:next", CODEX_THREAD_ID: "new-thread" });
    const abort = new AbortController();
    const first = spawnKeylight(["task", "wait"], { signal: abort.signal });
    const retry = spawnKeylight(["task", "wait"], { signal: abort.signal });
    try {
      await eventually(() => harness.launches().length === 2, "a single wake to the new supervisor");
      await Bun.sleep(200);
      expect(harness.launches()).toHaveLength(2);
      const { tellReporter: reporting } = await Bun.file(join(repo.folder("demo"), ".keylight.json")).json();
      process.kill(reporting, "SIGKILL");
      harness.cue("returned");
      await eventually(() => harness.launches().length === 3, "the replacement waiter to retry the wake");
      record.recordSupervisor("block:replacement", () => null, "codex:replacement");
      using _takeover = scopedEnv({ REX_BLOCK: "block:replacement", CODEX_THREAD_ID: "replacement" });
      const replacement = { pane: "block:replacement", session: "codex:replacement" };
      expect(record.steps().claimTellReport(replacement, ref, "turn-ended")).toBeUndefined();
      harness.cue("acknowledge");
      const results = await Promise.all([first, retry]);
      expect(results.filter((out) => out.code === 0).map((out) => out.stdout)).toEqual([failed.stdout]);
      const messages = harness.launches().map(({ argv }) => [argv[2], argv.at(-1)]);
      const message = `keylight task wait: ${failed.stdout.trim()}`;
      expect(messages).toEqual([
        ["old-thread", message],
        ["new-thread", message],
        ["new-thread", message],
      ]);
      expect((await keylight("task", "wait")).stdout).toContain("confirmed permission prompt");
      expect((await keylight("task", "wait")).stdout).toContain("tdd is delivered");
    } finally {
      harness.cue("returned");
      harness.cue("acknowledge");
      abort.abort();
      await Promise.allSettled([first, retry]);
    }
  }, 15_000);

  test("a stalled or delivered opening asks for a fresh answer only when it can receive one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const folder = repo.folder("demo");
    const check = [
      'cd "$KEYLIGHT_TASK_FOLDER"',
      "touch checking",
      "for i in $(seq 1 300); do test -f checked && exit 1; sleep 0.05; done",
      "exit 1",
    ].join("\n");
    writeWorkflows(repo, `${TWO}steps:\n  research:\n    check: |\n      ${check.replaceAll("\n", "\n      ")}\n`);
    const name = "research";
    const pane = record.runner!.pane!;
    const session = "thread";
    record.progress(name).recordSession(session, record.step(name)!.occurrence);
    const target = {
      step: name,
      occurrence: record.step(name)!.occurrence!,
      launch: "launch",
      pane,
      since: record.runner!.since,
      session,
    };
    const id = acceptTell(record, target, "Check the fixture.");
    const attempt = claimSubmission(record, target)!;
    const turn = { launch: target.launch, occurrence: target.occurrence, session, turn: "turn" };
    appendEvent(folder, name, { ...turn, event: "prompt", ref: attempt.ref, by: "harness" });
    expect(record.progress(name).answer("done")).toEqual({ deferred: true });
    record.recordState(name, { is: "stalled" });
    expect(conditionOf(repo, () => true)).toBeNull();

    appendEvent(folder, name, { ...turn, event: "turn-end", background: 0 });
    writeFileSync(join(folder, "02-research-demo.md"), "# Research\n");
    const answering = spawnKeylight(["step", "answer", "done"]);
    await eventually(() => existsSync(join(folder, "checking")), "the evidence check to start");
    expect(conditionOf(repo, () => true)).toBeNull();
    record.recordState(name, { is: "delivered", at: new Date().toISOString() });
    expect(conditionOf(repo, () => true)).toBeNull();
    const supervisor = { pane: SUPERVISOR };
    const during = record.steps().claimTellReport(supervisor, attempt.ref, "turn-ended")!;
    expect(during.freshAnswer).toBeUndefined();
    record.steps().finishTellReport(supervisor, during, false);
    writeFileSync(join(folder, "checked"), "");
    const refused = await answering;
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`${name} is not finished:`);

    record.recordState(name, { is: "stalled" });
    const previous = { pane: SUPERVISOR, session: "codex:previous" };
    record.recordSupervisor(SUPERVISOR, () => null, previous.session);
    const claim = record.steps().claimTellReport(previous, attempt.ref, "turn-ended")!;
    expect(claim.freshAnswer).toBe(`research:fresh-answer:${id}`);
    record.recordSupervisor(SUPERVISOR, () => null);
    record.steps().finishTellReport(previous, claim, true);
    expect(record.steps().nextTellReport()).toBeUndefined();
    expect(record.supervisor?.told).toBeUndefined();
    expect((await keylight("task", "wait")).stdout).toContain(
      "research awaits the person's fresh completion decision.",
    );
  });

  test("concurrent waits cannot wake the supervisor twice for one confirmation", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using harness = fakeHarness();
    using _pane = inSupervisor({ CODEX_THREAD_ID: "thread-3" });
    const record = supervisedTask(repo, rex);
    const runner = record.runner?.pane;
    appendEvent(repo.folder("demo"), "research", { event: "launch", prompted: true, pane: runner });
    appendEvent(repo.folder("demo"), "research", { event: "permission-prompt", id: "ask" });
    record.recordState("research", { is: "permission", request: "ask" });
    harness.plan({ queue: [{ session: [{ awaitCue: "woken" }, { exit: 0 }] }, {}] });
    const abort = new AbortController();
    const first = spawnKeylight(["task", "wait"], { signal: abort.signal });
    const waits = [first];
    try {
      await eventually(() => harness.launches()[0], "the first wait to wake the supervisor", 4000);
      const second = spawnKeylight(["task", "wait"], { signal: abort.signal });
      waits.push(second);
      expect(await stillPending(second)).toBe(true);
      expect(harness.launches()).toHaveLength(1);

      harness.cue("woken");
      expect((await first).stdout).toContain("research had a confirmed permission prompt.");
      expect(await stillPending(second)).toBe(true);
      record.recordState("research", { is: "problem", problem: "it failed" });
      expect((await second).stdout).toContain("research stopped at a problem:");
      expect(harness.launches()).toHaveLength(2);
    } finally {
      harness.cue("woken");
      abort.abort();
      await Promise.allSettled(waits);
    }
  }, 15_000);

  test("hears nothing of a hold the person has released, and reports a later one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const held = `research is held in pane ${record.runner?.pane}.\nNext:  keylight step release --task demo research\n`;
    expect((await keylight("step", "hold", "research")).code).toBe(0);
    expect((await keylight("task", "wait")).stdout).toBe(held);

    const waiting = keylight("task", "wait");
    expect((await keylight("step", "release", "research")).code).toBe(0);
    expect(await stillPending(waiting)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("research:working");
    expect((await keylight("step", "hold", "research")).code).toBe(0);
    expect((await waiting).stdout).toBe(held);
  });

  test("queues the report to a Codex supervisor, and reports it again when the queue fails", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using harness = fakeHarness();
    using _pane = inSupervisor({ CODEX_THREAD_ID: "thread-3" });
    const record = supervisedTask(repo, rex);
    harness.plan({ queue: [{ exit: 1 }, {}] });
    const line = `research is working in pane ${record.runner?.pane}.`;

    expect(await keylight("task", "wait")).toEqual({
      code: 1,
      stdout: `${line}\n`,
      stderr:
        "keylight: could not wake this session: codex queue exited with status 1. The next keylight task wait reports it again.\n",
    });
    expect(readRecord(repo).supervisor?.told).toBeUndefined();
    expect(await keylight("task", "wait")).toEqual({ code: 0, stdout: `${line}\n`, stderr: "" });
    expect(harness.launches().map(({ argv }) => argv)).toEqual([
      ["queue", "--thread", "thread-3", "--message", `keylight task wait: ${line}`],
      ["queue", "--thread", "thread-3", "--message", `keylight task wait: ${line}`],
    ]);
  });

  test("wakes a Codex supervisor with the error when another pane takes the task over", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using harness = fakeHarness();
    using _pane = inSupervisor({ CODEX_THREAD_ID: "thread-3" });
    const record = supervisedTask(repo, rex);
    record.recordTold(SUPERVISOR, "research:working");
    harness.plan({ queue: [{}] });

    const waiting = keylight("task", "wait");
    expect(await stillPending(waiting)).toBe(true);
    record.recordSupervisor("block:other", () => null);
    expect((await waiting).code).toBe(1);
    expect(harness.launches().map(({ argv }) => argv)).toEqual([
      ["queue", "--thread", "thread-3", "--message", "keylight task wait: demo is supervised from pane block:other."],
    ]);
  });

  test("exits once another pane supervises the task, and is refused outside the supervisor's pane", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    record.recordTold(SUPERVISOR, "research:working");

    const waiting = keylight("task", "wait");
    expect(await stillPending(waiting)).toBe(true);
    record.recordSupervisor("block:other", () => null);
    expect(await waiting).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: demo is supervised from pane block:other.\n",
    });
    expect(record.recordTold(SUPERVISOR, "research:working")).toBe(false);

    writeRecord(repo, {}, { workflow: "two" });
    expect(await keylight("task", "wait")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: this pane does not supervise demo.\nNext:  keylight step open\n",
    });
    using _outside = scopedEnv({ REX_BLOCK: undefined });
    expect((await keylight("task", "wait")).stderr).toBe(
      "keylight: keylight task wait reports to the supervisor's Rex pane, and this is not a Rex pane.\n",
    );
  });
});
