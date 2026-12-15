// A step's event log, the commands a supervised session appends to it with,
// and how each harness's hook payloads, recorded from live sessions, read.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESSES, type hookKinds } from "../harness";
import { hasActiveTurn, interruptedTurns } from "../step-progress";
import type { StepEvent } from "../step-progress/log";
import { writeRecord, writeWorkflows } from "./run-support";
import {
  appendEvent,
  eventReader,
  FIXTURES,
  fakeRex,
  keylight,
  pipedStdin,
  scopedEnv,
  tempDir,
  tempRepo,
} from "./support";

const kinds = (events: StepEvent[]) => events.map(({ event }) => event);

describe("the event log", () => {
  test("keeps one line per event in order and skips a damaged line", () => {
    using folder = tempDir();
    appendEvent(folder.path, "tdd", { event: "launch", session: "s1", prompted: true });
    appendFileSync(join(folder.path, ".keylight-events", "tdd.jsonl"), '{"at":"x","event":"prom\n["not an event"]\n');
    appendEvent(folder.path, "tdd", { event: "delivery", session: "s1" });
    const events = eventReader(folder.path, "tdd")();
    expect(kinds(events)).toEqual(["launch", "delivery"]);
    expect(events[0]).toMatchObject({ session: "s1", prompted: true, at: expect.stringMatching(/^\d{4}-/) });
    expect(eventReader(folder.path, "research")()).toEqual([]);
  });

  test("is read again only once its size has changed", () => {
    using folder = tempDir();
    const read = eventReader(folder.path, "tdd");
    expect(read()).toEqual([]);
    appendEvent(folder.path, "tdd", { event: "delivery", session: "s1" });
    const first = read();
    expect(kinds(first)).toEqual(["delivery"]);
    expect(read()).toBe(first);
    appendEvent(folder.path, "tdd", { event: "turn-end", session: "s1", background: 0 });
    expect(kinds(read())).toEqual(["delivery", "turn-end"]);
  });

  test("answers a hook whether its session's turn is active, and which tell turns it left unended", () => {
    using folder = tempDir();
    const launched = { occurrence: "o1", launch: "l1", session: "s1" };
    const other = { ...launched, session: "s2" };
    expect(hasActiveTurn(folder.path, "tdd", launched)).toBeUndefined();
    appendEvent(folder.path, "tdd", { event: "prompt", by: "person", ...launched });
    appendEvent(folder.path, "tdd", { event: "turn-end", background: 0, ...other });
    expect(hasActiveTurn(folder.path, "tdd", launched)).toBe(true);
    appendEvent(folder.path, "tdd", { event: "turn-end", background: 0, ...launched });
    appendEvent(folder.path, "tdd", { event: "prompt", by: "person", ...other });
    expect(hasActiveTurn(folder.path, "tdd", launched)).toBe(false);

    for (const turn of ["t1", "t2"])
      appendEvent(folder.path, "tdd", { event: "tell-start", ref: "r", turn, ...launched });
    appendEvent(folder.path, "tdd", { event: "tell-start", ref: "r", turn: "t3", ...other });
    appendEvent(folder.path, "tdd", { event: "tell-end", turn: "t1", outcome: "ok", ...launched });
    expect(interruptedTurns(folder.path, "tdd", launched)).toEqual(["t2"]);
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
    {
      using _stdin = pipedStdin("not json");
      expect((await keylight("step", "event", "tool-end")).code).toBe(0);
    }
    const events = eventReader(folder.path, "tdd")();
    expect(events.map(({ at: _, ...rest }) => rest)).toEqual([
      { event: "prompt", session: "thread-1", by: "person" },
      { event: "turn-end", background: 0 },
      { event: "tool-end", request: expect.stringMatching(/^tool·/) },
    ]);
    expect(readFileSync(join(folder.path, ".keylight-events", "tdd.jsonl"), "utf8")).not.toContain("never kept");
  });

  test("is refused for an unknown event, and outside a supervised session", async () => {
    using folder = tempDir();
    {
      using _session = session(folder.path);
      using _stdin = pipedStdin("{}");
      expect(await keylight("step", "event", "notification")).toMatchObject({
        code: 1,
        stderr:
          'keylight: unknown event "notification": expected prompt, turn-end, permission, tool-end, permission-prompt, tool-batch, tell-prompt, tell-start, tell-end, tell-gap, tell-drop, tell-readiness\n',
      });
    }
    using _stdin = pipedStdin("{}");
    using _outside = scopedEnv({ KEYLIGHT_HARNESS: "constructor", KEYLIGHT_TASK_FOLDER: folder.path });
    expect(await keylight("step", "event", "prompt")).toMatchObject({
      code: 1,
      stderr: "keylight: keylight step event is run by the hooks of a supervised step's session\n",
    });
  });

  test("a readiness check whose payload names no foreground turn reads the session's last prompt or turn end", async () => {
    using folder = tempDir();
    using _session = session(folder.path);
    using _launch = scopedEnv({ KEYLIGHT_STEP_OCCURRENCE: "o1", KEYLIGHT_STEP_LAUNCH: "l1" });
    using rex = fakeRex(folder.path);
    const pane = rex.standIn();
    rex.programStatus(pane, { app: "claude-code", state: "working" });
    const readiness = async () => {
      using _stdin = pipedStdin(JSON.stringify({ session_id: "s1", pane }));
      return (await keylight("step", "event", "tell-readiness")).stdout;
    };
    expect(await readiness()).toBe("working\n");
    const observed = { occurrence: "o1", launch: "l1", session: "s1" };
    appendEvent(folder.path, "tdd", { event: "prompt", by: "person", ...observed });
    appendEvent(folder.path, "tdd", { event: "prompt", by: "person", ...observed, session: "s2" });
    expect(await readiness()).toBe("working\n");
    appendEvent(folder.path, "tdd", { event: "turn-end", background: 0, ...observed });
    expect(await readiness()).toBe("idle\n");
  });

  test("both harnesses name the session in session_id", () => {
    for (const harness of Object.values(HARNESSES)) {
      expect(harness.readHook("prompt", { session_id: "abc" })).toEqual({
        event: "prompt",
        session: "abc",
        by: "person",
      });
      expect(harness.readHook("turn-end", null)).toEqual({ event: "turn-end", background: 0 });
    }
    expect(HARNESSES.claude.sessionId({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "t1" })).toBe("c1");
    expect(HARNESSES.codex.sessionId({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "t1" })).toBe("t1");
  });

  test("only Claude Code can confirm a permission prompt, and each notification names an occurrence", () => {
    const payload = { session_id: "abc", notification_type: "permission_prompt" };
    const first = HARNESSES.claude.readHook("permission-prompt", payload);
    expect(first).toMatchObject({ event: "permission-prompt", session: "abc" });
    expect(HARNESSES.claude.readHook("permission-prompt", payload)).not.toEqual(first);
    expect(HARNESSES.claude.readHook("permission-prompt", { notification_type: "idle_prompt" })).toBeUndefined();
    expect(HARNESSES.claude.readHook("permission-prompt", null)).toBeUndefined();
    expect(HARNESSES.codex.readHook("permission-prompt", payload)).toBeUndefined();
  });
});

describe("hook payloads recorded from live sessions", () => {
  const read = (harness: "claude" | "codex", kind: (typeof hookKinds)[number], name: string = kind) => {
    const { session: _, ...observed } = HARNESSES[harness].readHook(
      kind,
      JSON.parse(readFileSync(join(FIXTURES, "hooks", harness, `${name}.json`), "utf8")),
    )!;
    return observed as Record<string, unknown>;
  };

  test("a Claude Code prompt is the person's unless the harness wrote it for a returning sub-agent or command", () => {
    expect(read("claude", "prompt")).toEqual({
      event: "prompt",
      by: "person",
      promptId: "b129c333-a9f2-47fd-9225-51df03e5b37b",
    });
    expect(read("claude", "prompt", "prompt-task-notification")).toEqual({
      event: "prompt",
      by: "harness",
      promptId: "886593df-181b-4a13-b9ca-48058f8e2d14",
    });
    expect(HARNESSES.claude.readHook("prompt", { prompt: '<agent-message from="a1">done' })).toMatchObject({
      by: "harness",
    });
    expect(read("codex", "prompt")).toEqual({
      event: "prompt",
      by: "person",
      turn: "01a23528-c335-7102-a009-b2138442f5f3",
    });
  });

  test("a Claude Code turn end counts the sub-agents and background commands still running, naming the sub-agents", () => {
    expect(read("claude", "turn-end")).toEqual({
      event: "turn-end",
      background: 0,
      promptId: "b129c333-a9f2-47fd-9225-51df03e5b37b",
    });
    expect(read("claude", "turn-end", "turn-end-background")).toEqual({
      event: "turn-end",
      background: 3,
      promptId: "40df8d58-65cc-4da6-a62f-d9a0688c055c",
      agents: ["a3197060741b0cc6a", "a22d929151d9cf19f"],
    });
    expect(read("codex", "turn-end")).toEqual({
      event: "turn-end",
      background: 0,
      turn: "01a23528-c335-7102-a009-b2138442f5f3",
    });
  });

  test("a permission request and its finished tool call name the same request, in either harness", () => {
    const turns = {
      claude: { promptId: "b129c333-a9f2-47fd-9225-51df03e5b37b" },
      codex: { turn: "01a23528-c335-7102-a009-b2138442f5f3" },
    };
    for (const harness of ["claude", "codex"] as const) {
      const asked = read(harness, "permission");
      expect(asked).toEqual({ event: "permission", request: expect.stringMatching(/^Bash·\w+$/) });
      expect(read(harness, "tool-end")).toEqual({ ...asked, event: "tool-end", ...turns[harness] });
    }
    const subagent = read("claude", "permission", "permission-subagent");
    expect(subagent).toMatchObject({ agent: "a3197060741b0cc6a" });
    expect(read("claude", "tool-end", "tool-end-subagent")).toEqual({
      ...subagent,
      event: "tool-end",
      promptId: "40df8d58-65cc-4da6-a62f-d9a0688c055c",
    });
    const other = read("claude", "permission", "permission-subagent-denied");
    expect(other.agent).not.toBe(subagent.agent);
    expect(other).not.toEqual(subagent);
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
    expect(eventReader(folder, "research-questions")()).toEqual([]);

    appendFileSync(join(folder, "01-research-questions-demo.md"), "# Questions\n");
    expect(await keylight("step", "deliver")).toEqual({
      code: 0,
      stdout:
        "research-questions is delivered. keylight concludes it once this turn ends and any hold is cleared with keylight step release --task demo research-questions.\n",
      stderr: "",
    });
    expect(eventReader(folder, "research-questions")()).toEqual([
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
    expect(eventReader(folder, "tdd")()[0]).toMatchObject({ event: "delivery", session: "thread-9" });
  });

  test("tells an interactive step that asks no answer it concludes at turn end, without a release", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "steps:\n  tdd: { confirm: false }\n");
    writeRecord(repo, {});
    const folder = repo.folder("demo");
    appendFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
    using _session = inSession(folder, "tdd", { KEYLIGHT_HARNESS: "claude", CLAUDE_CODE_SESSION_ID: "s1" });

    expect((await keylight("step", "deliver")).stdout).toBe(
      "tdd is delivered. keylight concludes it once this turn ends.\n",
    );
  });

  test("is refused outside a supervised session, and for a step the workflow does not have", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "workflows:\n  short: { description: A test workflow., steps: [research] }\n");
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
