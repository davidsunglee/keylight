// Mid-turn tells through the hooks a busy Claude Code or Codex session runs,
// the acknowledgement it sends back, and what the supervisor hears of them.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook, recordReviewObservation } from "../hooks";
import { type LiveTellTarget, logObservation } from "../step-progress";
import {
  acceptTell,
  CAPACITY,
  CONVERSATION,
  claimSubmission,
  LAUNCH,
  PANE,
  REVIEWED_STEP,
  reviewedStep,
  task,
} from "./step-progress-support";
import { eventReader, keylight, scopedEnv } from "./support";

/**
 * `step` of a fresh task, open in a supervised `harness` session whose
 * launch "a" reported its opening prompt for turn "t1", with that harness's
 * hooks run as the session's would be.
 */
function busyStep(harness: "claude" | "codex", step = "tdd") {
  const demo = task();
  const record = demo.open();
  const { since } = record.takeRunner(PANE, () => null);
  const session = harness === "codex" ? "thread" : "s1";
  record.openStep(step, { harness, id: session }, { pane: PANE });
  const occurrence = record.step(step)!.occurrence!;
  const target: LiveTellTarget = { step: step, occurrence, session, pane: PANE, since, launch: "a" };
  logObservation(demo.folder, step, { event: "launch", prompted: true, pane: PANE, occurrence, launch: "a", session });
  const env = {
    KEYLIGHT_HARNESS: harness,
    KEYLIGHT_TASK_FOLDER: demo.folder,
    KEYLIGHT_STEP: step,
    KEYLIGHT_STEP_OCCURRENCE: occurrence,
    KEYLIGHT_STEP_LAUNCH: "a",
  };
  const named = harness === "codex" ? "turn_id" : "prompt_id";
  const tool = harness === "codex" ? "tool-end" : "tool-batch";
  const hook = (kind: string, turn: string, more: object = {}, hookEnv: object = env) => {
    // A later prompt must be distinguishable from the preceding claim or decision at millisecond precision.
    if (kind === "prompt" && turn !== "t1") Bun.sleepSync(2);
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
    return fresh.tellHistory(step);
  };
  /** Every report the supervisor has not heard, in order, each claimed and delivered; at most ten, so a repeat shows. */
  const reports = () => {
    const heard: string[] = [];
    while (heard.length < 10) {
      const steps = demo.open().steps();
      const next = steps.nextTellReport();
      if (!next) return heard;
      const claimed = steps.claimTellReport({ pane: "supervisor" }, next.ref, next.outcome)!;
      steps.finishTellReport({ pane: "supervisor" }, claimed, true);
      heard.push(`${next.tells.length}:${next.outcome}${next.turnOutcome ? `:${next.turnOutcome}` : ""}`);
    }
    return heard;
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
      `\nAnd the empty case.\n--- end of tell 1 of 1 · ${busy.history()[1]!.ref} ---`,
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
    test.each(["exit", "follow-up"] as const)("an acknowledged abort withdraws delivery before %s", async (after) => {
      using busy = busyStep(harness, "research");
      const { demo, target } = busy;
      writeFileSync(join(demo.folder, "checked"), "");
      const deliver = () => demo.open().progress("research").deliver(target);
      const track = () =>
        demo
          .open()
          .progress("research")
          .track({ sessionRunning: after !== "exit" });
      acceptTell(busy.record, busy.target, "Stop and rethink.");
      busy.afterTool("t1");
      expect((await busy.ack(busy.history()[0]!.ref!)).code).toBe(0);
      expect(deliver()).toMatchObject({ pending: true });
      recordHook(
        "tell-end",
        JSON.stringify({ session_id: "s1", turn_id: "native", prompt_id: "t1", outcome: "aborted" }),
        busy.env,
      );
      expect(busy.history()[0]).toMatchObject({ state: "turn ended", outcome: "aborted" });
      expect(busy.reports()).toEqual(["1:ack-received", "1:turn-ended:aborted"]);
      if (after === "exit") {
        logObservation(demo.folder, "research", { ...target, event: "exit", code: 0 });
        expect(track()).toMatchObject({ do: "stop" });
      } else {
        busy.hook("prompt", "t2", { prompt: "Check the result again." });
        busy.hook("turn-end", "t2", { background_tasks: [] });
        expect(track()).toMatchObject({ do: "wait", state: { is: "stalled" } });
        busy.hook("prompt", "t3", { prompt: "Make the correction." });
        expect(deliver()).toMatchObject({ pending: false });
        busy.hook("turn-end", "t3", { background_tasks: [] });
        expect(track()).toMatchObject({ do: "conclude" });
      }
    });

  test("reconciliation folds a turn end onto the acknowledgement written after its record snapshot", async () => {
    using busy = busyStep(harness);
    acceptTell(busy.record, busy.target, "Check the edge.");
    busy.afterTool("t1");
    const stale = busy.demo.open();
    const ref = stale.progress("tdd").facts().tells[0]!.ref!;
    expect((await busy.ack(ref)).code).toBe(0);
    busy.hook("turn-end", "t1", { background_tasks: [] });
    stale.steps().reconcile();
    expect(stale.progress("tdd").facts().tells[0]).toMatchObject({ ref, state: "turn ended" });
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

  test("a tell withdraws an earlier delivery, and delivery waits until the tells are acknowledged", async () => {
    using busy = busyStep(harness);
    const { record, target, demo } = busy;
    writeFileSync(join(demo.folder, "revision"), "");
    const deliver = () =>
      demo.open().progress("tdd").deliver({ session: target.session, occurrence: target.occurrence, launch: "a" });
    expect(deliver()).toMatchObject({ pending: false });
    acceptTell(record, target, "One more thing.");
    expect(deliver()).toEqual({ refused: expect.stringContaining("have not reached this session yet") });
    const passed = busy.afterTool("t1")!;
    const [attempt] = busy.history();
    expect(deliver()).toEqual({ refused: expect.stringContaining(`${attempt!.ref} reached this session`) });
    expect(JSON.stringify(deliver())).not.toContain("One more thing.");
    expect(passed.additionalContext).toContain("One more thing.");
    const deliveries = () => eventReader(demo.folder, "tdd")().filter((event) => event.event === "delivery");
    expect(deliveries()).toHaveLength(1);
    expect((await busy.ack(attempt!.ref!)).code).toBe(0);
    busy.hook("turn-end", "t1", { background_tasks: [], stop_hook_active: true });
    expect(demo.open().progress("tdd").track({ sessionRunning: true }).state).toEqual({ is: "waiting" });

    busy.hook("prompt", "t2", { prompt: "Deliver it again." });
    expect(deliver()).toMatchObject({ pending: false });
    busy.hook("turn-end", "t2", { background_tasks: [] });
    expect(deliveries()).toHaveLength(2);
    expect(demo.open().progress("tdd").track({ sessionRunning: true }).state).toMatchObject({ is: "delivered" });
  });

  test("a tell to a held, delivered step withdraws the delivery the hold kept, and an early answer waits for it", async () => {
    using busy = busyStep(harness, "research");
    const { record, target, demo } = busy;
    writeFileSync(join(demo.folder, "checked"), "");
    const state = () => demo.open().progress("research").track({ sessionRunning: true }).state;
    const held = record.progress("research").holdTarget();
    record.progress("research").hold(held.token, true);
    demo.open().progress("research").deliver({ session: target.session, occurrence: target.occurrence, launch: "a" });
    busy.hook("turn-end", "t1", { background_tasks: [] });
    expect(state()).toEqual({ is: "held", delivered: true });
    busy.hook("prompt", "t2", { prompt: "Look over it once more." });
    acceptTell(record, target, "Rename it first.");
    expect(state()).toEqual({ is: "held", delivered: false });
    expect(demo.open().progress("research").answer("done")).toEqual({ deferred: true });
    busy.afterTool("t2");
    expect((await busy.ack(busy.history()[0]!.ref!)).code).toBe(0);
    busy.hook("turn-end", "t2", { background_tasks: [] });
    expect(state()).toEqual({ is: "held", delivered: false });
    expect(demo.open().step("research")).toMatchObject({ freshAnswer: true });
    expect(demo.open().step("research")?.answer).toBeUndefined();
    expect(demo.open().progress("research").answer("done")).toEqual({ deferred: false });
  });

  test("a dismissed unacknowledged correction leaves a withdrawn delivery needing a fresh one, even after a clean quit", () => {
    using busy = busyStep(harness, "implement-outline");
    const { demo, record, target } = busy;
    writeFileSync(join(demo.folder, "revision"), "");
    const step = () => demo.open().progress("implement-outline");
    expect(step().deliver(target)).toMatchObject({ pending: false });
    acceptTell(record, target, "Preserve existing behaviour.");
    busy.afterTool("t1");
    busy.hook("turn-end", "t1", { background_tasks: [] });
    const [tell] = busy.history();
    expect(tell).toMatchObject({ state: "uncertain", decisionRef: tell!.ref });
    step().decideSubmission(tell!.decisionRef!, "dismiss");
    logObservation(demo.folder, "implement-outline", { ...target, event: "exit", code: 0 });
    const action = step().track({ sessionRunning: false });
    expect(action.do).not.toBe("conclude");
    expect(action.state).toMatchObject({ is: "delivered" });
    expect(demo.open().isDone("implement-outline")).toBe(false);
    expect(step().answer("done")).toEqual({ deferred: false });
    expect(step().track({ sessionRunning: false }).do).toBe("conclude");
  });

  test("sending a withdrawn delivery back, or telling again, does not let a clean quit stand in for a fresh one", () => {
    using busy = busyStep(harness, "implement-outline");
    const { demo, record, target } = busy;
    writeFileSync(join(demo.folder, "revision"), "");
    const step = () => demo.open().progress("implement-outline");
    expect(step().deliver(target)).toMatchObject({ pending: false });
    acceptTell(record, target, "Preserve existing behaviour.");
    busy.afterTool("t1");
    busy.hook("turn-end", "t1", { background_tasks: [] });
    const [tell] = busy.history();
    step().decideSubmission(tell!.decisionRef!, "dismiss");
    expect(step().answer("open")).toEqual({ deferred: false });
    busy.hook("prompt", "t2", { prompt: "Carry on." });
    acceptTell(record, target, "And keep the tests.");
    expect(demo.open().step("implement-outline")?.withdrawnDelivery?.sentBackAt).toBeUndefined();
    busy.afterTool("t2");
    busy.hook("turn-end", "t2", { background_tasks: [] });
    for (const told of busy.history().filter((each) => each.decisionRef))
      step().decideSubmission(told.decisionRef!, "dismiss");
    logObservation(demo.folder, "implement-outline", { ...target, event: "exit", code: 0 });
    const action = step().track({ sessionRunning: false });
    expect(action.do).not.toBe("conclude");
    expect(action.state).toMatchObject({ is: "delivered" });
  });

  test("a tell after the person sent a fresh delivery back adds no confirmation to a clean quit", () => {
    using busy = busyStep(harness, "implement-outline");
    const { demo, record, target } = busy;
    writeFileSync(join(demo.folder, "revision"), "");
    const step = () => demo.open().progress("implement-outline");
    const dismissAll = () => {
      for (const told of busy.history().filter((each) => each.decisionRef))
        step().decideSubmission(told.decisionRef!, "dismiss");
    };
    expect(step().deliver(target)).toMatchObject({ pending: false });
    acceptTell(record, target, "Preserve existing behaviour.");
    busy.afterTool("t1");
    busy.hook("turn-end", "t1", { background_tasks: [] });
    dismissAll();
    busy.hook("prompt", "t2", { prompt: "Carry on." });
    expect(step().deliver(target)).toMatchObject({ pending: false });
    busy.hook("turn-end", "t2", { background_tasks: [] });
    expect(step().answer("open")).toEqual({ deferred: false });
    busy.hook("prompt", "t3", { prompt: "Look again." });
    acceptTell(record, target, "And keep the tests.");
    busy.afterTool("t3");
    busy.hook("turn-end", "t3", { background_tasks: [] });
    dismissAll();
    logObservation(demo.folder, "implement-outline", { ...target, event: "exit", code: 0 });
    expect(step().track({ sessionRunning: false }).do).toBe("conclude");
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

describe("an uncertain Codex turn with two acknowledged batches", () => {
  test("asks each decision once, however many waits follow", async () => {
    using busy = busyStep("codex");
    for (const text of ["A", "B"]) {
      acceptTell(busy.record, busy.target, text);
      busy.afterTool("t1");
      expect((await busy.ack(busy.history().at(-1)!.ref!)).code).toBe(0);
    }
    expect(busy.reports()).toEqual(["1:ack-received", "1:ack-received"]);
    busy.hook("prompt", "t2", { prompt: "Escape, then something else." });
    const [a, b] = busy.history();
    expect(busy.reports()).toEqual(["1:turn-end-uncertain", "1:turn-end-uncertain"]);
    expect([a!.decisionRef, b!.decisionRef]).toEqual([`${a!.ref}/2`, `${b!.ref}/2`]);
    expect(busy.reports()).toEqual([]);

    // A wake that fails to reach the supervisor leaves the decision to ask again.
    const ask = (pane: string, delivered: boolean) => {
      const steps = busy.demo.open().steps();
      const next = steps.nextTellReport();
      if (!next) return undefined;
      const claimed = steps.claimTellReport({ pane }, next.ref, next.outcome)!;
      steps.finishTellReport({ pane }, claimed, delivered);
      return claimed.choice?.ref;
    };
    busy.demo.open().recordSupervisor("block:new-supervisor", () => null);
    expect(ask("block:new-supervisor", false)).toBe(`${a!.ref}/2`);
    expect(ask("block:new-supervisor", true)).toBe(`${a!.ref}/2`);
    expect(ask("block:new-supervisor", true)).toBe(`${b!.ref}/2`);
    expect(ask("block:new-supervisor", true)).toBeUndefined();

    // Deciding one leaves the other told.
    busy.record.progress("tdd").decideSubmission(`${a!.ref}/2`, "dismiss");
    expect(ask("block:new-supervisor", true)).toBeUndefined();
  });

  test("a single decision an earlier keylight recorded still counts as told", async () => {
    using busy = busyStep("codex");
    acceptTell(busy.record, busy.target, "A");
    busy.afterTool("t1");
    const [a] = busy.history();
    expect((await busy.ack(a!.ref!)).code).toBe(0);
    busy.hook("prompt", "t2", { prompt: "Escape, then something else." });
    const file = join(busy.demo.folder, ".keylight.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.supervisor.tellDecisions = { tdd: `${a!.ref}:turn-end-uncertain` };
    writeFileSync(file, JSON.stringify(stored));
    expect(busy.reports()).toEqual([]);
  });
});

describe("a mid-turn tell to a busy native reviewer", () => {
  /** `keylight step event review` as the reviewer's hook runs it, for the review's harness. */
  const reviewEvent = (folder: string, observations: object[], point?: object) => {
    const payload = { folder, step: REVIEWED_STEP, observations, ...(point && { point }) };
    const result = recordReviewObservation(JSON.stringify(payload));
    if (typeof result === "string") throw new Error(result);
    return result?.output;
  };

  test("passes after a top-level tool call and at one Stop, printed as the reviewer's harness reads hook output", () => {
    using fx = reviewedStep();
    const on = { launch: LAUNCH, session: CONVERSATION, turn: "r1" };
    reviewEvent(fx.demo.folder, [{ ...on, event: "prompt" }]);
    fx.tellReviewer("Look at the retries.");
    const point = { ...on, writable: "/private/review", capacity: CAPACITY };
    const tool = JSON.parse(reviewEvent(fx.demo.folder, [], { ...point, hook: "tool" })!);
    expect(tool.hookSpecificOutput).toMatchObject({ hookEventName: "PostToolUse" });
    expect(tool.hookSpecificOutput.additionalContext).toContain("Look at the retries.");
    const ref = /tell attempt ([0-9a-f]{8})/.exec(tool.hookSpecificOutput.additionalContext)![1]!;
    reviewEvent(fx.demo.folder, [{ ...on, event: "acknowledgement", ref }]);

    fx.tellReviewer("And the timeouts.");
    const ended = [{ ...on, event: "turn-end", background: 0 }];
    const stop = JSON.parse(reviewEvent(fx.demo.folder, ended, { ...point, hook: "stop" })!);
    expect(stop).toMatchObject({ decision: "block", reason: expect.stringContaining("And the timeouts.") });
    expect(fx.tells().map(({ state }) => state)).toEqual(["ack received", "ack requested"]);
    expect(reviewEvent(fx.demo.folder, ended, { ...point, hook: "stop" })).toBeUndefined();
    expect(fx.tells().map(({ state }) => state)).toEqual(["turn ended", "uncertain"]);
    expect(fx.tells()[1]).toMatchObject({
      problem: expect.stringContaining("before the reviewer wrote its acknowledgement"),
    });
  });
});
