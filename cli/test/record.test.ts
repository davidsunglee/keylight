import { describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskRecord } from "../record";
import { ConfigError, loadSettings } from "../settings";
import { tempDir } from "./support";

const settings = loadSettings(join(import.meta.dir, "no-such-config"));
const TARGET = { workflow: "design", profile: "default", checkout: "/checkout" };

describe("TaskRecord", () => {
  test("create refuses a workflow or profile the settings do not define, and a task that has a record", () => {
    using folder = tempDir();
    expect(() => TaskRecord.create(folder.path, { ...TARGET, workflow: "nope" }, settings)).toThrow(ConfigError);
    expect(() => TaskRecord.create(folder.path, { ...TARGET, profile: "nope" }, settings)).toThrow(
      new ConfigError('no profile named "nope". Known: default'),
    );
    expect(readdirSync(folder.path)).toEqual([]);

    expect(TaskRecord.create(folder.path, TARGET, settings)).not.toBeNull();
    expect(TaskRecord.create(folder.path, TARGET, settings)).toBeNull();
  });

  test("create counts the steps whose documents are already there as done, up to the first missing one", () => {
    using folder = tempDir();
    writeFileSync(join(folder.path, "01-research-questions-x.md"), "");
    writeFileSync(join(folder.path, "03-tdd-x.md"), "");
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    expect(record.nextStep(settings)).toBe("research");
    expect(record.isDone("tdd")).toBe(false);
  });

  test("a change keeps what another process changed in the record meanwhile", () => {
    using folder = tempDir();
    const runner = TaskRecord.create(folder.path, TARGET, settings)!;
    const other = TaskRecord.open(folder.path)!;

    other.keepNote("tdd", "Use the retry design");
    runner.openStep("research", { harness: "claude", id: "abc" });

    const reread = TaskRecord.open(folder.path)!;
    expect(reread.note("tdd")).toBe("Use the retry design");
    expect(reread.step("research")).toMatchObject({ status: "started", session: { harness: "claude", id: "abc" } });
  });

  test("in dry-run mode every change stays in memory", () => {
    using folder = tempDir();
    const record = TaskRecord.openOrCreate(folder.path, { checkout: "/checkout" }, settings, { dryRun: true });
    record.finishStep("research-questions");
    expect(record.isDone("research-questions")).toBe(true);
    expect(readdirSync(folder.path)).toEqual([]);
  });

  test("retargeting refuses a newly given profile the settings lack, and keeps a recorded one that has gone", () => {
    using folder = tempDir();
    const withOld = { ...settings, profiles: { ...settings.profiles, old: {} } };
    const record = TaskRecord.create(folder.path, { ...TARGET, profile: "old" }, withOld)!;

    expect(() => record.retarget({ profile: "nope" }, settings)).toThrow(ConfigError);
    record.retarget({ workflow: "direct" }, settings);
    expect([record.workflow, record.profile]).toEqual(["direct", "old"]);
    expect(record.resolved(settings).unknownProfile).toBe('no profile named "old". Known: default');
  });

  test("recording the task worktree marks the step that creates it done and reports whether it is still there", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    expect(record.taskWorktreeState()).toBe("absent");

    record.recordTaskWorktree({ path: folder.path, baseCommit: "abc" }, settings);
    expect(record.isDone("worktree")).toBe(true);
    expect(record.taskWorktreeState()).toBe("present");

    record.recordTaskWorktree({ path: join(folder.path, "gone"), baseCommit: "abc" }, settings);
    expect(record.taskWorktreeState()).toBe("removed");
  });
});
