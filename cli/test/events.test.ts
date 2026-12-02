// A step's event log, the commands a supervised session appends to it with,
// and what the runner works out from it.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, type Observation, readEvents, resetEvents, type StepEvent } from "../events";
import { HARNESSES } from "../harness";
import type { Step } from "../settings";
import { deriveStepState } from "../track";
import { writeRecord, writeWorkflows } from "./run-support";
import { keylight, pipedStdin, scopedEnv, tempDir, tempRepo } from "./support";

const kinds = (events: StepEvent[]) => events.map(({ event }) => event);

describe("the event log", () => {
  test("keeps one line per event in order, skips a damaged line, and starts over when reset", () => {
    using folder = tempDir();
    appendEvent(folder.path, "tdd", { event: "launch", session: "s1", prompted: true });
    appendFileSync(join(folder.path, ".keylight-events", "tdd.jsonl"), '{"at":"x","event":"prom\n["not an event"]\n');
    appendEvent(folder.path, "tdd", { event: "delivery", session: "s1" });
    const events = readEvents(folder.path, "tdd");
    expect(kinds(events)).toEqual(["launch", "delivery"]);
    expect(events[0]).toMatchObject({ session: "s1", prompted: true, at: expect.stringMatching(/^\d{4}-/) });
    expect(readEvents(folder.path, "research")).toEqual([]);

    resetEvents(folder.path, "tdd");
    expect(readEvents(folder.path, "tdd")).toEqual([]);
  });
});

describe("keylight step event", () => {
  function session(folder: string, harness = "claude") {
    mkdirSync(folder, { recursive: true });
    return scopedEnv({ KEYLIGHT_HARNESS: harness, KEYLIGHT_TASK_FOLDER: folder, KEYLIGHT_STEP: "tdd" });
  }

  test("appends the hook's event with the session its payload names, and prints nothing", async () => {
    using folder = tempDir();
    using _session = session(folder.path, "codex");
    {
      using _stdin = pipedStdin(JSON.stringify({ session_id: "thread-1", prompt: "never kept" }));
      expect(await keylight("step", "event", "prompt")).toEqual({ code: 0, stdout: "", stderr: "" });
    }
    {
      using _stdin = pipedStdin("not json");
      expect((await keylight("step", "event", "turn-end")).code).toBe(0);
    }
    const events = readEvents(folder.path, "tdd");
    expect(events.map(({ at: _, ...rest }) => rest)).toEqual([
      { event: "prompt", session: "thread-1" },
      { event: "turn-end" },
    ]);
  });

  test("is refused for an unknown event, and outside a supervised session", async () => {
    using folder = tempDir();
    {
      using _session = session(folder.path);
      using _stdin = pipedStdin("{}");
      expect(await keylight("step", "event", "permission")).toMatchObject({
        code: 1,
        stderr: 'keylight: unknown event "permission": expected prompt or turn-end\n',
      });
    }
    using _stdin = pipedStdin("{}");
    using _outside = scopedEnv({ KEYLIGHT_HARNESS: "constructor", KEYLIGHT_TASK_FOLDER: folder.path });
    expect(await keylight("step", "event", "prompt")).toMatchObject({
      code: 1,
      stderr: "keylight: keylight step event is run by the hooks of a supervised step's session\n",
    });
  });

  test("both harnesses name the session in session_id", () => {
    for (const harness of Object.values(HARNESSES)) {
      expect(harness.readHook("prompt", { session_id: "abc" })).toEqual({ session: "abc" });
      expect(harness.readHook("turn-end", null)).toEqual({});
    }
    expect(HARNESSES.claude.sessionId({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "t1" })).toBe("c1");
    expect(HARNESSES.codex.sessionId({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "t1" })).toBe("t1");
  });
});

describe("keylight step deliver", () => {
  function inSession(folder: string, step: string, harness: Record<string, string>) {
    return scopedEnv({
      KEYLIGHT_TASK: "demo",
      KEYLIGHT_TASK_FOLDER: folder,
      KEYLIGHT_STEP: step,
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: undefined,
      ...harness,
    });
  }

  test("is refused while the evidence is missing, and records the delivery once it is there", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, {});
    const folder = repo.folder("demo");
    using _session = inSession(folder, "research-questions", {
      KEYLIGHT_HARNESS: "claude",
      CLAUDE_CODE_SESSION_ID: "s1",
    });

    expect(await keylight("step", "deliver")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: research-questions is not finished: no research-questions document was written to the task folder. Put that right, then deliver it again.\n",
    });
    expect(readEvents(folder, "research-questions")).toEqual([]);

    appendFileSync(join(folder, "01-research-questions-demo.md"), "# Questions\n");
    expect(await keylight("step", "deliver")).toEqual({
      code: 0,
      stdout: "research-questions is delivered. keylight concludes it once this turn ends.\n",
      stderr: "",
    });
    expect(readEvents(folder, "research-questions")).toEqual([
      { at: expect.any(String), event: "delivery", session: "s1" },
    ]);
  });

  test("tells an interactive step's session it waits for the person, and takes a Codex session from its thread", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, {});
    const folder = repo.folder("demo");
    appendFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
    using _session = inSession(folder, "tdd", { KEYLIGHT_HARNESS: "codex", CODEX_THREAD_ID: "thread-9" });

    expect((await keylight("step", "deliver")).stdout).toBe(
      "tdd is delivered. Once this turn ends, it waits for the person to confirm it in the supervisor.\n",
    );
    expect(readEvents(folder, "tdd")[0]).toMatchObject({ event: "delivery", session: "thread-9" });
  });

  test("is refused outside a supervised session, and for a step the workflow does not have", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "workflows:\n  short: [research]\n");
    writeRecord(repo, {}, { workflow: "short" });
    {
      using _outside = inSession(repo.folder("demo"), "research", {});
      expect(await keylight("step", "deliver")).toMatchObject({
        code: 1,
        stderr: "keylight: keylight step deliver is run by a supervised step's session, as its last act.\n",
      });
    }
    using _session = inSession(repo.folder("demo"), "tdd", { KEYLIGHT_HARNESS: "claude" });
    expect((await keylight("step", "deliver")).stderr).toBe('keylight: "tdd" is not a step of the short workflow.\n');
  });
});

describe("deriveStepState", () => {
  const autonomous: Step = { mode: "headless" };
  const interactive: Step = { mode: "interactive" };
  let clock = 0;
  const at = (event: Observation): StepEvent => ({ ...event, at: new Date(++clock).toISOString() });
  const launch = (session?: string) => at({ event: "launch", session, prompted: true });

  test("an autonomous step concludes once a turn ends after its delivery, and not before", () => {
    const delivered = [launch("s"), at({ event: "prompt", session: "s" }), at({ event: "delivery", session: "s" })];
    expect(deriveStepState(delivered, autonomous)).toEqual({ state: { is: "working" }, session: "s" });
    const ended = [...delivered, at({ event: "turn-end", session: "s" })];
    expect(deriveStepState(ended, autonomous)).toEqual({ state: { is: "working" }, session: "s", conclude: "done" });
    expect(
      deriveStepState([launch("s"), at({ event: "turn-end", session: "s" })], autonomous).conclude,
    ).toBeUndefined();
  });

  test("an interactive step's delivery, or the person quitting it, leaves it delivered", () => {
    const ended = [launch("s"), at({ event: "delivery", session: "s" }), at({ event: "turn-end", session: "s" })];
    const turnEnd = ended[2]!.at;
    expect(deriveStepState(ended, interactive)).toEqual({ state: { is: "delivered", at: turnEnd }, session: "s" });
    const quitLater = [...ended, at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quitLater, interactive).state).toEqual({ is: "delivered", at: turnEnd });
    const talkedOn = [...ended, at({ event: "prompt", session: "s" }), at({ event: "turn-end", session: "s" })];
    expect(deriveStepState(talkedOn, interactive).state).toEqual({ is: "delivered", at: turnEnd });
    const deliveredAgain = [...ended, at({ event: "delivery", session: "s" }), at({ event: "turn-end", session: "s" })];
    expect(deriveStepState(deliveredAgain, interactive).state).toEqual({ is: "delivered", at: turnEnd });
    const quit = [launch("s"), at({ event: "exit", session: "s", code: 0 })];
    expect(deriveStepState(quit, interactive).state).toEqual({ is: "delivered", at: quit[1]!.at });
    expect(deriveStepState(quit, autonomous).conclude).toBe("done");
    expect(deriveStepState(ended, { ...interactive, confirm: false }).conclude).toBe("done");
  });

  test("the person's answer concludes a step from any state, or sends back the deliveries before it", () => {
    const working = [launch("s"), at({ event: "prompt", session: "s" })];
    const answer = (outcome: "done" | "done-stop" | "open") => ({ outcome, at: new Date(++clock).toISOString() });
    expect(deriveStepState(working, interactive, answer("done")).conclude).toBe("done");
    const failed = [...working, at({ event: "exit", session: "s", code: 3 })];
    expect(deriveStepState(failed, autonomous, answer("done-stop")).conclude).toBe("done-stop");

    const delivered = [...working, at({ event: "delivery", session: "s" }), at({ event: "turn-end", session: "s" })];
    const sentBack = answer("open");
    expect(deriveStepState(delivered, interactive, sentBack)).toEqual({ state: { is: "working" }, session: "s" });
    const again = [...delivered, at({ event: "delivery", session: "s" }), at({ event: "turn-end", session: "s" })];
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
    const ended = [launch("s"), at({ event: "delivery", session: "s" }), at({ event: "turn-end", session: "s" })];
    expect(deriveStepState([...ended, at({ event: "exit", session: "s", code: 143 })], autonomous).conclude).toBe(
      "done",
    );
  });

  test("only the latest launch counts, another session's lines are left out, and a new session is named by its first line", () => {
    const earlier = [launch("s"), at({ event: "delivery", session: "s" })];
    expect(
      deriveStepState([...earlier, launch("s"), at({ event: "turn-end", session: "s" })], autonomous).conclude,
    ).toBeUndefined();
    const stale = [launch("s"), at({ event: "delivery", session: "old" }), at({ event: "turn-end", session: "s" })];
    expect(deriveStepState(stale, autonomous).conclude).toBeUndefined();
    const codex = [launch(), at({ event: "prompt", session: "t1" }), at({ event: "exit", code: 0 })];
    expect(deriveStepState(codex, autonomous)).toMatchObject({ session: "t1", conclude: "done" });
  });
});
