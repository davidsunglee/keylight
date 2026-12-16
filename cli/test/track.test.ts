// What the runner works out from a step's event log and what the person said,
// at a given moment: the clock is an input, so each wait's boundary is exact.

import { describe, expect, test } from "bun:test";
import type { Step } from "../settings";
import { deriveStepState } from "../step-progress/derive";
import type { Observation, StepEvent } from "../step-progress/log";
import type { StepProgress } from "../step-progress/stored";
import { scopedEnv } from "./support";

// The runner's waits, unscaled, stated apart from its own so a change to either fails here.
const NOT_STARTED_AFTER_MS = 15_000;

const autonomous: Step = { mode: "headless" };
const interactive: Step = { mode: "interactive" };

let clock = Date.parse("2026-12-01T00:00:00Z");
const tick = () => new Date(++clock).toISOString();
const at = <T extends Observation>(event: T): T & { at: string } => ({ ...event, at: tick() });
const launch = (session?: string) => at({ event: "launch", session, prompted: true });
const prompt = (by: "person" | "harness" = "person") => at({ event: "prompt", session: "s", by });
const turnEnd = (background = 0, agents?: string[]) =>
  at({ event: "turn-end", session: "s", background, ...(agents && { agents }) });
const delivery = () => at({ event: "delivery", session: "s" });
const permission = (request: string, agent?: string) =>
  at({ event: "permission", session: "s", request, ...(agent && { agent }) });
const toolEnd = (request: string, agent?: string) =>
  at({ event: "tool-end", session: "s", request, ...(agent && { agent }) });
const permissionPrompt = (id: string) => at({ event: "permission-prompt", session: "s", id });
const answer = (outcome: "done" | "done-stop" | "open"): StepProgress => ({ answer: { outcome, at: tick() } });
const hold = (): StepProgress => ({ heldAt: tick() });

/** A launched session whose opening message has arrived. */
const started = () => [launch("s"), prompt()];

describe("deriveStepState", () => {
  test("an autonomous step concludes once a turn ends after its delivery, and not before", () => {
    const delivered = [...started(), delivery()];
    expect(deriveStepState(delivered, autonomous)).toEqual({ state: { is: "working" }, session: "s" });
    const ended = [...delivered, turnEnd()];
    expect(deriveStepState(ended, autonomous)).toEqual({ state: { is: "working" }, session: "s", conclude: "done" });
    expect(deriveStepState([...started(), turnEnd()], autonomous).conclude).toBeUndefined();
  });

  test("an interactive step's delivery, or the person quitting it, leaves it delivered", () => {
    const ended = [launch("s"), delivery(), turnEnd()];
    const turnEndAt = ended[2]!.at;
    expect(deriveStepState(ended, interactive)).toEqual({
      state: { is: "delivered", at: turnEndAt },
      session: "s",
      awaitingConfirmation: true,
    });
    expect(deriveStepState([...ended, permissionPrompt("approval")], interactive)).toMatchObject({
      state: { is: "permission", request: "approval" },
      awaitingConfirmation: true,
    });
    const quitLater = [...ended, at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quitLater, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const talkedOn = [...ended, prompt(), turnEnd()];
    expect(deriveStepState(talkedOn, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const deliveredAgain = [...ended, delivery(), turnEnd()];
    expect(deriveStepState(deliveredAgain, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const quit = [launch("s"), at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, interactive).state).toEqual({ is: "delivered", at: quit[1]!.at });
    expect(deriveStepState(ended, { ...interactive, confirm: false }).conclude).toBe("done");
  });

  test("an older recorded launch can send back only its own clean exit", () => {
    const occurrence = "open";
    const first = [...started(), at({ event: "exit", code: 0 })].map((event) => ({ ...event, occurrence }));
    const progress = { occurrence };
    const exited = deriveStepState(first, interactive, progress).cleanExit!;
    expect(exited).toMatchObject({ session: "s", withdrawn: false });
    const withdrawn = {
      ...progress,
      withdrawnDelivery: { eventCount: first.length, exitedLaunch: exited.launch },
      queuedTell: true as const,
    };
    expect(deriveStepState(first, interactive, withdrawn).cleanExit?.withdrawn).toBe(true);
    const again = deriveStepState([...first, ...first], interactive, withdrawn);
    expect(again.cleanExit?.withdrawn).toBe(false);
    expect(again.state.is).toBe("problem");
  });

  test("a delivery without a launch ID identifies the only launch in its occurrence", () => {
    const occurrence = "open";
    const first = { ...launch("s"), occurrence, launch: "first" };
    const second = { ...first, launch: "second" };
    const delivered = [
      { ...delivery(), occurrence },
      { ...at({ event: "exit", code: 0 }), occurrence, launch: "second" },
    ];
    expect(deriveStepState([second, ...delivered], interactive, { occurrence }).cleanExit?.session).toBe("s");
    expect(
      deriveStepState([first, second, ...delivered], interactive, { occurrence }).cleanExit?.session,
    ).toBeUndefined();
  });

  test("an exit with an unclaimed tell leaves the opening recoverable", () => {
    const authorized = tick();
    const events = [...started(), delivery(), turnEnd(), at({ event: "exit", session: "s", code: 0 })];
    const waiting = { pendingTells: true, queuedTell: true } as const;
    for (const progress of [waiting, { ...waiting, resend: { action: "resend" as const, at: authorized } }])
      expect(deriveStepState(events, autonomous, progress)).toMatchObject({
        state: { is: "problem", problem: "the session exited with a tell waiting to be submitted" },
      });
  });

  test("an authorized resend only resumes an exit already observed at the decision", () => {
    const launched = { ...launch("s"), launch: "replacement" };
    for (const [code, problem] of [
      [0, "the session exited without delivering"],
      [7, "the session exited with status 7"],
    ] as const) {
      const exit = at({ event: "exit", session: "s", launch: launched.launch, code });
      const events = [launched, prompt(), exit];
      const waiting = { pendingTells: true, queuedTell: true } as const;
      const resend = { action: "resend", at: exit.at } as const;
      for (const exitedLaunch of [null, "original"])
        expect(deriveStepState(events, autonomous, { ...waiting, resend: { ...resend, exitedLaunch } }).state).toEqual({
          is: "problem",
          problem,
        });
      expect(
        deriveStepState(events, autonomous, { ...waiting, resend: { ...resend, exitedLaunch: launched.launch } }).state
          .is,
      ).toBe("working");
      expect(deriveStepState(events, autonomous, { ...waiting, resend: { ...resend, at: tick() } }).state.is).toBe(
        "working",
      );
    }
  });

  test("a previous turn's Stop finishes its delivery and preserves the foreground prompt", () => {
    for (const [previous, current] of [
      ["A", "B"],
      ["A", undefined],
      [undefined, "B"],
    ]) {
      const launched = { ...launch("s"), launch: "first", pane: "p" };
      const opening = { ...prompt(), turn: previous, launch: "first" };
      const firstDelivery = delivery();
      const foreground = { ...prompt(), turn: current };
      const nextDelivery = delivery();
      const stopped = { ...turnEnd(), turn: previous };
      const observed = [launched, opening, firstDelivery, foreground, stopped];
      expect(deriveStepState(observed, interactive)).toMatchObject({
        state: { is: "delivered", at: stopped.at },
        foreground: { activityAt: foreground.at },
      });
      expect(deriveStepState(observed, autonomous).conclude).toBeUndefined();
      const currentStop = { ...turnEnd(), turn: current };
      expect(deriveStepState([...observed, currentStop], autonomous).conclude).toBe("done");

      const stoppedCurrent = [launched, opening, firstDelivery, foreground, currentStop];
      expect(deriveStepState(stoppedCurrent, autonomous).conclude).toBeUndefined();
      expect(deriveStepState(stoppedCurrent, interactive).state).toEqual({ is: "waiting" });
      const lateStop = { ...turnEnd(), turn: previous };
      expect(deriveStepState([...stoppedCurrent, lateStop], interactive).state).toEqual({
        is: "delivered",
        at: lateStop.at,
      });
      expect(deriveStepState([...stoppedCurrent, lateStop], autonomous).conclude).toBe("done");

      expect(deriveStepState([launched, opening, foreground, nextDelivery, stopped], interactive)).toMatchObject({
        state: { is: "working" },
        foreground: { activityAt: nextDelivery.at },
      });
    }
  });

  test("an autonomous session must deliver before a clean exit can conclude it", () => {
    const quit = () => at({ event: "exit", session: "s", code: 0 });
    expect(deriveStepState([...started(), quit()], autonomous)).toEqual({
      state: { is: "problem", problem: "the session exited without delivering" },
      session: "s",
    });
    expect(deriveStepState([...started(), delivery(), quit()], autonomous).conclude).toBe("done");
  });

  test("resuming after a failed launch requires a new delivery when the first never finished", () => {
    for (const [original, resumed] of [
      [undefined, undefined],
      ["first", "second"],
    ]) {
      const events = [
        launch("s"),
        { ...prompt(), turn: original },
        delivery(),
        at({ event: "exit", session: "s", code: 1 }),
        at({ event: "launch", session: "s", prompted: true, resumed: true }),
        { ...prompt(), turn: resumed },
        { ...turnEnd(), turn: resumed },
      ];
      expect(deriveStepState(events, autonomous)).toEqual({ state: { is: "stalled" }, session: "s" });
      const quit = at({ event: "exit", session: "s", code: 0 });
      expect(deriveStepState([...events, quit], autonomous)).toEqual({
        state: { is: "problem", problem: "the session exited without delivering" },
        session: "s",
      });
    }
  });

  test("the person's answer concludes a step from any state, or sends back the deliveries before it", () => {
    const working = started();
    expect(deriveStepState(working, interactive, answer("done")).conclude).toBe("done");
    const failed = [...working, at({ event: "exit", session: "s", code: 3 })];
    expect(deriveStepState(failed, autonomous, answer("done-stop")).conclude).toBe("done-stop");
    const stalled = [...working, turnEnd()];
    expect(deriveStepState(stalled, autonomous, answer("done")).conclude).toBe("done");

    const delivered = [...working, delivery(), turnEnd()];
    const sentBack = answer("open");
    expect(deriveStepState(delivered, interactive, sentBack)).toEqual({ state: { is: "waiting" }, session: "s" });
    const again = [...delivered, delivery(), turnEnd()];
    expect(deriveStepState(again, interactive, sentBack).state).toEqual({ is: "delivered", at: again.at(-1)!.at });

    const quit = [...working, at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, interactive, answer("open"))).toEqual({ state: { is: "working" }, session: "s" });
  });

  test("a delivery a tell withdrew needs a fresh one before a quit concludes, across launches", () => {
    const step = { ...interactive, confirm: false };
    const quit = (session = "s", code = 0) => at({ event: "exit", session, code });
    const resumed = () => at({ event: "launch", session: "s", prompted: true, resumed: true });
    const delivered = [...started(), delivery(), turnEnd()];
    const progress = { withdrawnDelivery: { eventCount: delivered.length } };
    const told = [...delivered, prompt("harness"), turnEnd()];
    for (const events of [
      [...told, quit()],
      [...told, quit("s", 1), resumed(), prompt(), turnEnd(), quit()],
    ])
      expect(deriveStepState(events, step, progress)).toMatchObject({
        state: { is: "delivered" },
        awaitingConfirmation: true,
      });
    const freshThenNewSession = [...told, delivery(), turnEnd(), quit(), launch("s2"), quit("s2")];
    expect(deriveStepState(freshThenNewSession, step, progress).conclude).toBe("done");
  });

  test("a tell withdraws no delivery the person had already sent back", () => {
    const step = { ...interactive, confirm: false };
    const delivered = [...started(), delivery()];
    const sentBack = answer("open");
    const ended = [...delivered, turnEnd()];
    const told = [...ended, prompt("harness"), turnEnd(), at({ event: "exit", session: "s", code: 0 })];
    const progress = { ...sentBack, withdrawnDelivery: { eventCount: ended.length, sentBackAt: sentBack.answer!.at } };
    expect(deriveStepState(told, step, progress).conclude).toBe("done");
  });

  test("sending a withdrawn delivery back leaves it withdrawn, before or after the quit", () => {
    const step = { ...interactive, confirm: false };
    const quit = () => at({ event: "exit", session: "s", code: 0 });
    const resumed = () => at({ event: "launch", session: "s", prompted: true, resumed: true });
    const delivered = [...started(), delivery(), turnEnd()];
    const withdrawnDelivery = { eventCount: delivered.length };
    const told = [...delivered, prompt("harness"), turnEnd()];
    const quitThenOpen = [...told, quit()];
    const sentBackAfterQuit = { withdrawnDelivery, ...answer("open") };
    const resumedQuit = [...quitThenOpen, resumed(), prompt(), turnEnd(), quit()];
    expect(deriveStepState(resumedQuit, step, sentBackAfterQuit)).toMatchObject({
      state: { is: "delivered" },
      awaitingConfirmation: true,
    });
    const sentBackBeforeQuit = { withdrawnDelivery, ...answer("open") };
    expect(deriveStepState([...told, quit()], step, sentBackBeforeQuit)).toMatchObject({
      state: { is: "delivered" },
      awaitingConfirmation: true,
    });
  });

  test("a session that fails has a problem, unless it had already finished", () => {
    const failed = [launch("s"), at({ event: "exit", session: "s", code: 3 })];
    expect(deriveStepState(failed, autonomous)).toEqual({
      state: { is: "problem", problem: "the session exited with status 3" },
      session: "s",
    });
    const ended = [launch("s"), delivery(), turnEnd()];
    expect(deriveStepState([...ended, at({ event: "exit", session: "s", code: 143 })], autonomous).conclude).toBe(
      "done",
    );
    const interrupted = [...ended, prompt(), at({ event: "exit", session: "s", code: 143 })];
    expect(deriveStepState(interrupted, autonomous)).toEqual({
      state: { is: "problem", problem: "the session exited with status 143" },
      session: "s",
    });
    expect(deriveStepState(interrupted, { ...interactive, confirm: false })).toEqual({
      state: { is: "working" },
      session: "s",
    });
  });

  test("only the latest launch counts, another session's lines are left out, and a new session is named by its first line", () => {
    const earlier = [launch("s"), delivery()];
    expect(deriveStepState([...earlier, launch("s"), turnEnd()], autonomous).conclude).toBeUndefined();
    const stale = [launch("s"), at({ event: "delivery", session: "old" }), turnEnd()];
    expect(deriveStepState(stale, autonomous).conclude).toBeUndefined();
    const codex = [
      launch(),
      at({ event: "prompt", session: "t1", by: "person" }),
      at({ event: "delivery", session: "t1" }),
      at({ event: "exit", code: 0 }),
    ];
    expect(deriveStepState(codex, autonomous)).toMatchObject({ session: "t1", conclude: "done" });
  });
});

describe("holding an autonomous step", () => {
  test("ordinary and harness prompts track the turn without holding the step", () => {
    for (const by of ["person", "harness"] as const) {
      const working = [...started(), delivery(), turnEnd(), prompt(by)];
      expect(deriveStepState(working, autonomous).conclude).toBeUndefined();
      expect(deriveStepState([...working, turnEnd()], autonomous).conclude).toBe("done");
    }
  });

  test("release waits for an active follow-up turn and keeps its earlier delivery", () => {
    const delivered = [...started(), delivery(), turnEnd()];
    const held = hold();
    expect(deriveStepState(delivered, autonomous, held)).toMatchObject({
      state: { is: "held", delivered: true },
      awaitingDecision: true,
    });
    expect(deriveStepState(delivered, autonomous).conclude).toBe("done");

    const busy = [...delivered, prompt()];
    expect(deriveStepState(busy, autonomous, held).awaitingDecision).toBeUndefined();
    expect(deriveStepState(busy, autonomous).conclude).toBeUndefined();
    const promptedAgain = [...busy, turnEnd(), prompt()];
    expect(deriveStepState(promptedAgain, autonomous).conclude).toBeUndefined();
    expect(deriveStepState([...promptedAgain, turnEnd()], autonomous).conclude).toBe("done");
  });

  test("a held delivery stands after exit and across a resumed launch", () => {
    const held = hold();
    const beforeStop = [launch("s"), { ...prompt(), turn: "original" }, delivery()];
    const delivered = [...started(), delivery(), turnEnd()];
    const quit = at({ event: "exit", session: "s", code: 0 });
    expect(deriveStepState([...delivered, quit], autonomous, held)).toMatchObject({
      state: { is: "held", delivered: true },
      awaitingDecision: true,
    });
    expect(deriveStepState([...started(), delivery(), quit], autonomous, held).awaitingDecision).toBe(true);
    const resume = at({ event: "launch", session: "s", prompted: true, resumed: true });
    const resumedTurn = [
      { ...prompt(), turn: "resumed" },
      { ...turnEnd(), turn: "resumed" },
    ];
    expect(deriveStepState([...beforeStop, resume, ...resumedTurn], autonomous, held).awaitingDecision).toBeUndefined();
    expect(deriveStepState([...beforeStop, quit, resume, ...resumedTurn], autonomous, held).awaitingDecision).toBe(
      true,
    );
    expect(
      deriveStepState([...delivered, prompt(), resume, prompt(), turnEnd()], autonomous, held).awaitingDecision,
    ).toBe(true);
    expect(deriveStepState([...delivered, quit], autonomous, held).conclude).toBeUndefined();
    expect(deriveStepState([...delivered, quit], autonomous).conclude).toBe("done");
    for (const progress of [{}, held]) {
      const checking = deriveStepState([...delivered, quit], autonomous, { ...progress, checkingAnswer: process.pid });
      expect(checking.awaitingDecision).toBe(true);
      expect(checking.conclude).toBeUndefined();
    }
  });

  test("replay starts at the current opening even when a rerun resumes the same session", () => {
    const old = (event: StepEvent) => ({ ...event, occurrence: "old-opening" });
    const prior = [...started(), delivery(), turnEnd()].map(old);
    const occurrence = "new-opening";
    const fresh = at({ event: "launch", session: "s", prompted: true, occurrence });
    expect(deriveStepState(prior, autonomous, { occurrence }).conclude).toBeUndefined();
    const stale = [delivery(), turnEnd(), at({ event: "exit", session: "s", code: 0 })].map(old);
    const current = [prompt(), turnEnd()].map((event) => ({ ...event, occurrence }));
    expect(deriveStepState([...prior, fresh, ...stale, ...current], autonomous, { occurrence }).state).toEqual({
      is: "stalled",
    });
  });
});

describe("a session that stops or never starts", () => {
  test("an autonomous turn that ends with no delivery and nothing running stalls, until something returns", () => {
    expect(deriveStepState([...started(), turnEnd()], autonomous).state).toEqual({ is: "stalled" });
    expect(deriveStepState([...started(), turnEnd(2)], autonomous).state).toEqual({ is: "working" });
    const returned = [...started(), turnEnd(), prompt("harness")];
    expect(deriveStepState(returned, autonomous).state).toEqual({ is: "working" });
    expect(deriveStepState([...started(), turnEnd(), prompt()], autonomous).state).toEqual({ is: "working" });
  });

  test("an interactive turn that ends with no delivery waits for the person in its pane", () => {
    expect(deriveStepState([...started(), turnEnd()], interactive).state).toEqual({ is: "waiting" });
    expect(deriveStepState([...started(), turnEnd(1)], interactive).state).toEqual({ is: "working" });
    expect(deriveStepState([...started(), turnEnd(), prompt()], interactive).state).toEqual({ is: "working" });
  });

  test("a launch with no hook after it has not started once the wait has passed", () => {
    const launched = launch("s");
    const after = (ms: number) => Date.parse(launched.at) + ms;
    expect(deriveStepState([launched], autonomous, {}, after(NOT_STARTED_AFTER_MS - 1)).state).toEqual({
      is: "working",
    });
    expect(deriveStepState([launched], autonomous, {}, after(NOT_STARTED_AFTER_MS)).state).toEqual({
      is: "not-started",
    });
    expect(deriveStepState([launched, prompt()], autonomous, {}, after(NOT_STARTED_AFTER_MS)).state).toEqual({
      is: "working",
    });
    const unprompted = { ...launched, prompted: false };
    expect(deriveStepState([unprompted], interactive, {}, after(NOT_STARTED_AFTER_MS)).state).toEqual({
      is: "working",
    });
  });

  test("a resumed launch that never starts is not-started, even over a hold, and a quit one is not", () => {
    const steered = [...started(), prompt(), turnEnd()];
    const resumed = launch("s");
    const later = Date.parse(resumed.at) + NOT_STARTED_AFTER_MS;
    expect(deriveStepState([...steered, resumed], autonomous, hold(), later).state).toEqual({ is: "not-started" });
    const quit = [launch("s"), at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, interactive, {}, Date.parse(quit[0]!.at) + NOT_STARTED_AFTER_MS).state).toEqual({
      is: "delivered",
      at: quit[1]!.at,
    });
  });

  test("KEYLIGHT_WAIT_SCALE shortens every wait together", () => {
    using _scale = scopedEnv({ KEYLIGHT_WAIT_SCALE: "0.1" });
    const launched = launch("s");
    const when = Date.parse(launched.at) + NOT_STARTED_AFTER_MS / 10;
    expect(deriveStepState([launched], autonomous, {}, when).state).toEqual({ is: "not-started" });
  });
});

describe("permission prompts", () => {
  test("elapsed time never turns an ambiguous permission request into a human prompt", () => {
    const asked = [...started(), permission("Bash·1"), permission("Bash·2", "agent")];
    const later = Date.parse(asked.at(-1)!.at) + 60_000;
    expect(deriveStepState(asked, autonomous, {}, later).state).toEqual({ is: "working" });
    expect(deriveStepState([...asked, toolEnd("Bash·1")], autonomous).state).toEqual({ is: "working" });
  });

  test("confirmation counts immediately and each confirmed prompt has its own id", () => {
    const first = permissionPrompt("ask-1");
    const asked = [...started(), permission("Bash·1"), first];
    expect(deriveStepState(asked, autonomous, {}, Date.parse(first.at)).state).toEqual({
      is: "permission",
      request: "ask-1",
    });
    expect(deriveStepState([...asked, toolEnd("Bash·1")], autonomous).state).toEqual({ is: "working" });
    expect(deriveStepState([...asked, permissionPrompt("ask-2")], autonomous).state).toEqual({
      is: "permission",
      request: "ask-2",
    });
  });

  test("a person can dismiss a prompt and type again, but a harness-written prompt leaves it standing", () => {
    const asked = [...started(), permissionPrompt("ask-1")];
    expect(deriveStepState([...asked, prompt()], interactive).state).toEqual({ is: "working" });
    expect(deriveStepState([...asked, prompt("harness")], interactive).state).toMatchObject({ is: "permission" });
  });

  test("the session stops waiting for approval when its turn or session ends", () => {
    const asked = [...started(), permissionPrompt("ask-1")];
    expect(deriveStepState([...asked, turnEnd()], autonomous).state).toEqual({ is: "stalled" });
    const failed = [...asked, at({ event: "exit", session: "s", code: 3 })];
    expect(deriveStepState(failed, autonomous).state).toEqual({
      is: "problem",
      problem: "the session exited with status 3",
    });
  });

  test("a confirmed prompt clears when the step has evidence and delivers", () => {
    const delivered = [...started(), permissionPrompt("ask-1"), delivery()];
    expect(deriveStepState(delivered, autonomous).state).toEqual({ is: "working" });
    expect(deriveStepState([...delivered, turnEnd(1)], autonomous).conclude).toBe("done");
  });

  test("an ambiguous request after denial can recover and deliver, or stall without evidence", () => {
    const denied = [...started(), permission("Bash·1")];
    const recovered = [...denied, toolEnd("Bash·2"), delivery(), turnEnd()];
    expect(deriveStepState(recovered, autonomous).conclude).toBe("done");
    expect(deriveStepState([...denied, turnEnd()], autonomous).state).toEqual({ is: "stalled" });
  });
});
