// What a task needs from its supervisor, and `keylight task wait`, run in
// this process against a record the test writes, with no runner running.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepState, TaskRecord } from "../record";
import { loadSettings } from "../settings";
import { taskCondition } from "../wait";
import { done, readRecord, writeRecord, writeWorkflows } from "./run-support";
import { stillPending } from "./supervised-support";
import { fakeHarness, fakeRex, keylight, scopedEnv, type TempRepo, tempRepo } from "./support";

const TWO = "default: two\nworkflows:\n  two: { description: A test workflow., steps: [research, tdd] }\n";
const SUPERVISOR = "block:me";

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
      next: "keylight step answer <done | done-stop | open>",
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
    record.openStep("research", { harness: "claude" });
    const condition = (state: StepState) => {
      record.recordState("research", state);
      return conditionOf(repo, () => true);
    };
    expect(condition({ is: "held", delivered: false })).toEqual({
      key: "research:held:",
      line: "research is held in pane block:runner: the person typed into it, so it waits for them to hand it back.",
      next: "keylight step release",
    });
    expect(condition({ is: "held", delivered: true })).toMatchObject({
      key: "research:held:delivered:",
      line: expect.stringMatching(/, and it has delivered\.$/),
    });
    expect(condition({ is: "stalled" })).toMatchObject({ key: "research:stalled:", next: "keylight step answer done" });
    expect(condition({ is: "not-started" })).toMatchObject({ key: "research:not-started" });
    expect(condition({ is: "permission", request: "Bash·1" })).toEqual({
      key: "research:permission:Bash·1",
      line: "research waits at a permission prompt in pane block:runner.",
    });
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" });
    record.recordState("tdd", { is: "waiting" });
    expect(conditionOf(repo, () => true)).toEqual({
      key: "tdd:waiting",
      line: "tdd is open in pane block:runner for the person to work in.",
    });
  });

  test("a hold or stall after a release, or another request, is news again, and one that stands is not", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, TWO);
    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner("block:runner", () => null);
    record.openStep("research", { harness: "claude" });
    const key = (state: StepState) => {
      record.recordState("research", state);
      return conditionOf(repo, () => true)?.key;
    };
    const held = key({ is: "held", delivered: false });
    key({ is: "permission", request: "Bash·1" });
    expect(key({ is: "held", delivered: false })).toBe(held);
    record.recordRelease("research", () => ({ is: "working" }));
    expect(key({ is: "held", delivered: false })).not.toBe(held);

    const stalled = key({ is: "stalled" });
    expect(key({ is: "stalled" })).toBe(stalled);
    await Bun.sleep(2);
    record.recordRelease("research", () => ({ is: "working" }));
    expect(key({ is: "stalled" })).not.toBe(stalled);

    const asking = key({ is: "permission", request: "Bash·1" });
    expect(key({ is: "permission", request: "Bash·2" })).not.toBe(asking);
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
      next: "keylight step open",
    });
    record.recordState("research", { is: "problem", problem: "the session exited with status 3" });
    expect(conditionOf(repo, () => false)).toEqual({
      key: "research:problem",
      line: "research stopped at a problem: the session exited with status 3.",
      next: "keylight step open",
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
      key: "stopped-before:research",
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
  function supervisedTask(repo: TempRepo, rex: ReturnType<typeof fakeRex>): TaskRecord {
    writeWorkflows(repo, TWO);
    writeRecord(repo, {}, { workflow: "two" });
    const record = readRecord(repo);
    record.takeRunner(rex.standIn(), () => null);
    record.openStep("research", { harness: "claude" });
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

    const waiting = keylight("task", "wait");
    expect(await stillPending(waiting)).toBe(true);
    record.recordState("research", { is: "problem", problem: "it failed" });
    expect((await waiting).stdout).toBe("research stopped at a problem: it failed.\nNext:  keylight step open\n");

    const quiet = keylight("task", "wait");
    record.recordState("research", { is: "working" });
    expect(await stillPending(quiet)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("research:working");
    record.finishStep("research");
    record.openStep("tdd", { harness: "claude" });
    expect((await quiet).stdout).toBe(`tdd is open in pane ${runner} for the person to work in.\n`);

    const idle = keylight("task", "wait");
    record.recordState("tdd", { is: "waiting" });
    expect(await stillPending(idle)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("tdd:waiting");
    record.recordState("tdd", { is: "permission", request: "Bash·1" });
    expect((await idle).stdout).toBe(`tdd waits at a permission prompt in pane ${runner}.\n`);
  });

  test("hears nothing of a hold the person has released, and reports a later one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    using _pane = inSupervisor();
    const record = supervisedTask(repo, rex);
    const held = `research is held in pane ${record.runner?.pane}: the person typed into it, so it waits for them to hand it back.\nNext:  keylight step release\n`;
    record.recordState("research", { is: "held", delivered: false });
    expect((await keylight("task", "wait")).stdout).toBe(held);

    const waiting = keylight("task", "wait");
    expect((await keylight("step", "release")).code).toBe(0);
    expect(await stillPending(waiting)).toBe(true);
    expect(readRecord(repo).supervisor?.told).toBe("research:working");
    record.recordState("research", { is: "held", delivered: false });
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
