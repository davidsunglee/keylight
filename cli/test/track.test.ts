// What the runner works out from a step's event log and what the person said,
// at a given moment: the clock is an input, so each wait's boundary is exact.

import { describe, expect, test } from "bun:test";
import type { Observation, StepEvent } from "../events";
import type { PersonsWord } from "../record";
import type { Step } from "../settings";
import { deriveStepState } from "../track";
import { scopedEnv } from "./support";

// The runner's waits, unscaled, stated apart from its own so a change to either fails here.
const NOT_STARTED_AFTER_MS = 15_000;
const PERMISSION_REPORTED_AFTER_MS = 5_000;

const autonomous: Step = { mode: "headless" };
const interactive: Step = { mode: "interactive" };

let clock = Date.parse("2026-12-01T00:00:00Z");
const tick = () => new Date(++clock).toISOString();
const at = (event: Observation): StepEvent => ({ ...event, at: tick() });
const launch = (session?: string) => at({ event: "launch", session, prompted: true });
const prompt = (by: "person" | "harness" = "person") => at({ event: "prompt", session: "s", by });
const turnEnd = (background = 0, agents?: string[]) =>
  at({ event: "turn-end", session: "s", background, ...(agents && { agents }) });
const delivery = () => at({ event: "delivery", session: "s" });
const permission = (request: string, agent?: string) =>
  at({ event: "permission", session: "s", request, ...(agent && { agent }) });
const toolEnd = (request: string, agent?: string) =>
  at({ event: "tool-end", session: "s", request, ...(agent && { agent }) });
const answer = (outcome: "done" | "done-stop" | "open"): PersonsWord => ({ answer: { outcome, at: tick() } });
const release = (): PersonsWord => ({ releasedAt: tick() });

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
    expect(deriveStepState(ended, interactive)).toEqual({ state: { is: "delivered", at: turnEndAt }, session: "s" });
    const quitLater = [...ended, at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quitLater, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const talkedOn = [...ended, prompt(), turnEnd()];
    expect(deriveStepState(talkedOn, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const deliveredAgain = [...ended, delivery(), turnEnd()];
    expect(deriveStepState(deliveredAgain, interactive).state).toEqual({ is: "delivered", at: turnEndAt });
    const quit = [launch("s"), at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, interactive).state).toEqual({ is: "delivered", at: quit[1]!.at });
    expect(deriveStepState(quit, autonomous).conclude).toBe("done");
    expect(deriveStepState(ended, { ...interactive, confirm: false }).conclude).toBe("done");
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
  });

  test("only the latest launch counts, another session's lines are left out, and a new session is named by its first line", () => {
    const earlier = [launch("s"), delivery()];
    expect(deriveStepState([...earlier, launch("s"), turnEnd()], autonomous).conclude).toBeUndefined();
    const stale = [launch("s"), at({ event: "delivery", session: "old" }), turnEnd()];
    expect(deriveStepState(stale, autonomous).conclude).toBeUndefined();
    const codex = [launch(), at({ event: "prompt", session: "t1", by: "person" }), at({ event: "exit", code: 0 })];
    expect(deriveStepState(codex, autonomous)).toMatchObject({ session: "t1", conclude: "done" });
  });
});

describe("holding an autonomous step", () => {
  test("the person typing holds it, and the opening message and harness-written prompts do not", () => {
    expect(deriveStepState([...started(), prompt("harness"), turnEnd(1)], autonomous).state).toEqual({
      is: "working",
    });
    expect(deriveStepState([...started(), prompt()], autonomous).state).toEqual({ is: "held", delivered: false });
    expect(deriveStepState([...started(), prompt()], interactive).state).toEqual({ is: "working" });
    const resumed = [...started(), turnEnd(), launch("s"), prompt()];
    expect(deriveStepState(resumed, autonomous).state).toEqual({ is: "working" });
  });

  test("a hold keeps a finished session open until a release, which concludes it once its turn has ended", () => {
    const steered = [...started(), prompt(), delivery(), turnEnd()];
    expect(deriveStepState(steered, autonomous)).toEqual({ state: { is: "held", delivered: true }, session: "s" });
    expect(deriveStepState(steered, autonomous, release())).toMatchObject({ conclude: "done" });

    const busy = [...started(), prompt(), delivery(), turnEnd(), prompt()];
    const released = release();
    expect(deriveStepState(busy, autonomous, released).conclude).toBeUndefined();
    expect(deriveStepState([...busy, turnEnd()], autonomous, released).conclude).toBe("done");
    expect(deriveStepState([...busy, prompt(), turnEnd()], autonomous, released).state).toEqual({
      is: "held",
      delivered: true,
    });
  });

  test("a release before the delivery re-arms the step, and typing after it holds the step again", () => {
    const steered = [...started(), prompt()];
    const released = release();
    expect(deriveStepState(steered, autonomous, released).state).toEqual({ is: "working" });
    expect(deriveStepState([...steered, delivery(), turnEnd()], autonomous, released).conclude).toBe("done");
    expect(deriveStepState([...steered, prompt()], autonomous, released).state).toEqual({
      is: "held",
      delivered: false,
    });
  });

  test("a hold survives the session being resumed, and quitting the session concludes it", () => {
    const steered = [...started(), prompt(), turnEnd()];
    const resumed = [...steered, launch("s"), prompt(), delivery(), turnEnd()];
    expect(deriveStepState(resumed, autonomous).state).toEqual({ is: "held", delivered: true });
    const quit = [...steered, at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, autonomous).conclude).toBe("done");
  });
});

describe("a session that stops or never starts", () => {
  test("an autonomous turn that ends with no delivery and nothing running stalls, until something returns", () => {
    expect(deriveStepState([...started(), turnEnd()], autonomous).state).toEqual({ is: "stalled" });
    expect(deriveStepState([...started(), turnEnd(2)], autonomous).state).toEqual({ is: "working" });
    const returned = [...started(), turnEnd(), prompt("harness")];
    expect(deriveStepState(returned, autonomous).state).toEqual({ is: "working" });
    expect(deriveStepState([...started(), turnEnd(), prompt()], autonomous).state).toEqual({
      is: "held",
      delivered: false,
    });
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
    expect(deriveStepState([...steered, resumed], autonomous, {}, later).state).toEqual({ is: "not-started" });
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

describe("permission requests", () => {
  const standing = (events: StepEvent[], step: Step, ms: number, word: PersonsWord = {}) =>
    deriveStepState(events, step, word, Date.parse(events.find(({ event }) => event === "permission")!.at) + ms);

  test("a request is reported once it has stood for the wait, so an automatic review clears first", () => {
    const asked = [...started(), permission("Bash·1")];
    expect(standing(asked, interactive, PERMISSION_REPORTED_AFTER_MS - 1).state).toEqual({ is: "working" });
    expect(standing(asked, interactive, PERMISSION_REPORTED_AFTER_MS).state).toEqual({
      is: "permission",
      request: "Bash·1",
    });
    const reviewed = [...asked, toolEnd("Bash·1")];
    expect(standing(reviewed, interactive, PERMISSION_REPORTED_AFTER_MS).state).toEqual({ is: "working" });
  });

  test("overlapping requests clear one by one, matched by agent and request", () => {
    const asked = [...started(), permission("Bash·1", "a1"), permission("Bash·1", "a2"), permission("Bash·1", "a2")];
    const wait = PERMISSION_REPORTED_AFTER_MS + 10;
    expect(standing([...asked, toolEnd("Bash·1", "a1")], autonomous, wait).state).toMatchObject({
      is: "permission",
    });
    const oneLeft = [...asked, toolEnd("Bash·1", "a1"), toolEnd("Bash·1", "a2")];
    expect(standing(oneLeft, autonomous, wait).state).toMatchObject({ is: "permission" });
    expect(standing([...oneLeft, toolEnd("Bash·1", "a2")], autonomous, wait).state).toEqual({ is: "working" });
    expect(standing([...asked, toolEnd("Bash·1")], autonomous, wait).state).toMatchObject({ is: "permission" });
  });

  test("a request clears once its agent finishes another tool call, but not while a request beside it is answered", () => {
    const asked = [
      ...started(),
      permission("Bash·serve", "a1"),
      permission("Bash·1", "a2"),
      permission("Bash·2", "a2"),
    ];
    const wait = PERMISSION_REPORTED_AFTER_MS + 10;
    const mainAgent = [...asked, toolEnd("Bash·3")];
    expect(standing(mainAgent, autonomous, wait).state).toEqual({ is: "permission", request: "Bash·serve" });
    const movedOn = [...mainAgent, toolEnd("Bash·4", "a1")];
    expect(standing(movedOn, autonomous, wait).state).toEqual({ is: "permission", request: "Bash·1" });
    const besideAnswered = [...movedOn, toolEnd("Bash·1", "a2")];
    expect(standing(besideAnswered, autonomous, wait).state).toEqual({ is: "permission", request: "Bash·2" });
    expect(standing([...besideAnswered, toolEnd("Read·1", "a2")], autonomous, wait).state).toEqual({ is: "working" });
  });

  test("a turn end clears every request but a running sub-agent's, a denied one included, showing the state underneath", () => {
    const asked = [...started(), permission("Bash·1"), permission("Bash·2", "a1"), permission("Bash·3", "a2")];
    const wait = PERMISSION_REPORTED_AFTER_MS + 10;
    const ended = [...asked, turnEnd(2, ["a2"])];
    expect(standing(ended, interactive, wait).state).toEqual({ is: "permission", request: "Bash·3" });
    expect(standing([...ended, turnEnd()], interactive, wait).state).toEqual({ is: "waiting" });
    const held = [...started(), prompt(), permission("Bash·2")];
    expect(standing(held, autonomous, wait).state).toMatchObject({ is: "permission" });
    expect(standing([...held, toolEnd("Bash·2")], autonomous, wait).state).toEqual({ is: "held", delivered: false });
  });

  test("a request the person interrupted clears once they type again", () => {
    const interrupted = [...started(), permission("Bash·1")];
    expect(standing(interrupted, interactive, PERMISSION_REPORTED_AFTER_MS).state).toMatchObject({ is: "permission" });
    expect(standing([...interrupted, prompt()], interactive, PERMISSION_REPORTED_AFTER_MS).state).toEqual({
      is: "working",
    });
    const returned = [...interrupted, prompt("harness")];
    expect(standing(returned, interactive, PERMISSION_REPORTED_AFTER_MS).state).toMatchObject({ is: "permission" });
  });

  test("a request the session exits with clears, so a quit delivery stands", () => {
    const dismissed = [...started(), delivery(), turnEnd(), permission("Bash·1")];
    const quit = [...dismissed, at({ event: "exit", session: "s", code: 0 })];
    expect(standing(quit, interactive, PERMISSION_REPORTED_AFTER_MS).state).toEqual({
      is: "delivered",
      at: dismissed[3]!.at,
    });
  });

  test("a request does not keep a step from concluding", () => {
    const asked = [...started(), permission("Bash·1", "a1"), delivery(), turnEnd(1)];
    expect(standing(asked, autonomous, PERMISSION_REPORTED_AFTER_MS).conclude).toBe("done");
  });
});
