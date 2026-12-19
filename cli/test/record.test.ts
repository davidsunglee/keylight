import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, TaskError } from "../errors";
import { TaskRecord } from "../record";
import { withRecordLock } from "../record-lock";
import { loadSettings } from "../settings";
import { withSteps } from "./run-support";
import { tempDir } from "./support";

const settings = loadSettings(join(import.meta.dir, "no-such-config"));
const TARGET = { workflow: "design", profile: "claude", checkout: "/checkout" };
const create = (folder: string, target = TARGET) => withSteps(TaskRecord.create(folder, target, settings)!, settings);
const open = (folder: string) => withSteps(TaskRecord.open(folder)!, settings);

describe("TaskRecord", () => {
  test("create refuses a workflow or profile the settings do not define, and a task that has a record", () => {
    using folder = tempDir();
    expect(() => TaskRecord.create(folder.path, { ...TARGET, workflow: "nope" }, settings)).toThrow(ConfigError);
    expect(() => TaskRecord.create(folder.path, { ...TARGET, profile: "nope" }, settings)).toThrow(
      new ConfigError('no profile named "nope". Known: claude, codex'),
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
    expect(record.nextStep(record.resolved(settings))?.name).toBe("research");
    expect(record.isDone("tdd")).toBe(false);
  });

  test("a dry-run create counts documents to carry with those already there, and writes nothing", () => {
    using folder = tempDir();
    writeFileSync(join(folder.path, "01-research-questions-x.md"), "");
    const dryRun = (documentsToCarry: string[]) =>
      TaskRecord.create(folder.path, TARGET, settings, { dryRun: true, documentsToCarry })!;
    const carried = dryRun(["02-research-x.md"]);
    expect(carried.nextStep(carried.resolved(settings))?.name).toBe("tdd");
    expect(dryRun(["03-tdd-x.md"]).isDone("tdd")).toBe(false);
    expect(readdirSync(folder.path)).toEqual(["01-research-questions-x.md"]);

    TaskRecord.create(folder.path, TARGET, settings);
    expect(TaskRecord.create(folder.path, TARGET, settings, { dryRun: true })).toBeNull();
  });

  test("a change keeps what another process changed in the record meanwhile", () => {
    using folder = tempDir();
    const runner = create(folder.path);
    const other = TaskRecord.open(folder.path)!;

    other.keepNote("tdd", "Use the retry design");
    runner.openStep("research", { harness: "claude", id: "abc" });

    const reread = open(folder.path);
    expect(reread.notes("tdd")).toEqual(["Use the retry design"]);
    expect(reread.step("research")).toMatchObject({ status: "open", session: { harness: "claude", id: "abc" } });
  });

  test("the file groups each step's session and the task worktree", () => {
    using folder = tempDir();
    const record = create(folder.path);
    const occurrence = record.openStep("tdd", { harness: "codex" });
    record.progress("tdd").recordSession("abc", occurrence);
    record.recordTaskWorktree({ path: "/worktree", baseCommit: "123" }, settings);
    record.keepNote("pr", "Mention the migration");

    const at = expect.any(String);
    expect(JSON.parse(readFileSync(join(folder.path, ".keylight.json"), "utf8"))).toEqual({
      ...TARGET,
      taskWorktree: { path: "/worktree", baseCommit: "123" },
      steps: {
        tdd: {
          status: "open",
          changedAt: at,
          occurrence: expect.any(String),
          session: { harness: "codex", id: "abc" },
        },
        worktree: { status: "done", changedAt: at },
      },
      notes: { pr: ["Mention the migration"] },
    });
  });

  test("in dry-run mode every change stays in memory", () => {
    using folder = tempDir();
    const record = TaskRecord.openOrCreate(folder.path, { checkout: "/checkout" }, settings, { dryRun: true });
    record.keepNote("tdd", "Use the retry design");
    expect(record.notes("tdd")).toEqual(["Use the retry design"]);
    expect(readdirSync(folder.path)).toEqual([]);
  });

  test("retargeting refuses a newly given profile the settings lack, and keeps a recorded one that has gone", () => {
    using folder = tempDir();
    const withOld = { ...settings, profiles: { ...settings.profiles, old: settings.profiles.claude! } };
    const record = TaskRecord.create(folder.path, { ...TARGET, profile: "old" }, withOld)!;

    expect(() => record.retarget({ profile: "nope" }, settings)).toThrow(ConfigError);
    record.retarget({ workflow: "direct" }, settings);
    expect([record.workflow, record.profile]).toEqual(["direct", "old"]);
    expect(record.resolved(settings).unknownProfile).toBe('no profile named "old". Known: claude, codex');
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

  test("a change waits for the lock another process holds, and breaks one abandoned by a process that died", async () => {
    using folder = tempDir();
    TaskRecord.create(folder.path, TARGET, settings);
    const script = `
      const { withRecordLock } = await import(${JSON.stringify(join(import.meta.dir, "../record-lock.ts"))});
      withRecordLock(process.argv[1], () => {
        console.log("locked");
        Bun.sleepSync(60_000);
      });
    `;
    const holder = Bun.spawn([process.execPath, "-e", script, folder.path], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    const legacy = join(folder.path, ".keylight.lock");
    expect(() => writeFileSync(legacy, "", { flag: "wx" })).toThrow("EEXIST");
    expect(() => statSync(legacy)).toThrow();
    const writer = Bun.spawn([
      process.execPath,
      "-e",
      `const { TaskRecord } = await import(${JSON.stringify(join(import.meta.dir, "../record.ts"))});
       TaskRecord.open(process.argv[1]).keepNote("tdd", "waited");`,
      folder.path,
    ]);
    try {
      await Bun.sleep(150);
      expect(writer.exitCode).toBeNull();
      expect(TaskRecord.open(folder.path)?.notes("tdd")).toEqual([]);
    } finally {
      holder.kill("SIGKILL");
    }
    await holder.exited;
    expect(await writer.exited).toBe(0);
    expect(TaskRecord.open(folder.path)?.notes("tdd")).toEqual(["waited"]);
  });

  test("an updated writer waits for an older command even when its lock is over a second old", async () => {
    using folder = tempDir();
    const legacy = join(folder.path, ".keylight.lock");
    const released = join(folder.path, "releasing");
    const script = `
      import { writeFileSync, utimesSync, unlinkSync } from "node:fs";
      const [path, released] = process.argv.slice(1);
      writeFileSync(path, "", { flag: "wx" });
      utimesSync(path, 0, 0);
      console.log("locked");
      Bun.sleepSync(200);
      writeFileSync(released, "");
      unlinkSync(path);
    `;
    const holder = Bun.spawn([process.execPath, "-e", script, legacy, released], { stdout: "pipe" });
    try {
      await holder.stdout.getReader().read();
      withRecordLock(folder.path, () => expect(existsSync(released)).toBe(true));
      expect(await holder.exited).toBe(0);
    } finally {
      holder.kill();
    }
  });

  test("changes from processes writing at once are all kept", async () => {
    using folder = tempDir();
    TaskRecord.create(folder.path, TARGET, settings);
    const script = `
      const { TaskRecord } = await import(${JSON.stringify(join(import.meta.dir, "../record.ts"))});
      const record = TaskRecord.open(process.argv[1]);
      for (let i = 0; i < 20; i++) record.keepNote(process.argv[2] + "-" + i, "kept");
    `;
    const writers = ["a", "b", "c", "d"].map((name) =>
      Bun.spawn([process.execPath, "-e", script, folder.path, name], { stderr: "inherit" }),
    );
    expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual([0, 0, 0, 0]);
    const notes = JSON.parse(readFileSync(join(folder.path, ".keylight.json"), "utf8")).notes;
    expect(Object.keys(notes)).toHaveLength(80);
  });

  test("the runner is taken unless the check says why not, and a stop gives up a claim no pane took", () => {
    using folder = tempDir();
    const record = create(folder.path);
    record.takeRunner(undefined, (runner) => (runner ? "taken" : null));
    expect(record.runner).toEqual({ since: expect.any(String) });
    expect(() => record.takeRunner(undefined, (runner) => (runner ? "taken" : null))).toThrow(new TaskError("taken"));

    record.recordStop("no pane");
    expect([record.runner, record.stopped]).toEqual([undefined, "no pane"]);
    record.takeRunner("block:1", () => null);
    record.recordStop("it failed");
    expect(record.runner?.pane).toBe("block:1");

    record.openStep("tdd", { harness: "claude" });
    expect(TaskRecord.open(folder.path)?.stopped).toBeUndefined();
  });

  test("abandoning a claim releases only an unoccupied place", () => {
    using folder = tempDir();
    const record = create(folder.path);
    const claim = record.takeRunner(undefined, () => null);
    record.settleClaim(claim, undefined);
    expect(open(folder.path).runner).toBeUndefined();
    const next = record.takeRunner(undefined, () => null);
    open(folder.path).takeRunner("block:1", () => null);
    record.settleClaim(next, undefined);
    expect(open(folder.path).runner?.pane).toBe("block:1");
  });

  test("a claim takes the pane opened for it unless a runner took the place first, and a runner taking its pane clears the stop", () => {
    using folder = tempDir();
    const opener = TaskRecord.create(folder.path, TARGET, settings)!;
    const claim = opener.takeRunner(undefined, () => null);
    opener.settleClaim(claim, "block:1");
    expect(opener.runner?.pane).toBe("block:1");

    const late = opener.takeRunner(undefined, () => null);
    opener.recordStop("no pane");
    const runner = TaskRecord.open(folder.path)!;
    runner.takeRunner("block:3", () => null);
    opener.settleClaim(late, "block:2");
    expect(TaskRecord.open(folder.path)?.runner?.pane).toBe("block:3");
    expect(TaskRecord.open(folder.path)?.stopped).toBeUndefined();
  });

  test("the running step is the runner's, a code step or an open one, and a runner keeping a done step's session runs none", () => {
    using folder = tempDir();
    const record = create(folder.path);
    for (const name of ["research-questions", "research", "tdd", "structure-outline"]) record.finishStep(name);
    const workflow = record.resolved(settings);
    record.takeRunner("block:1", () => null);
    expect(record.runningStep(workflow)).toMatchObject({ name: "worktree", pane: "block:1" });

    record.recordTaskWorktree({ path: folder.path, baseCommit: "base" }, settings);
    expect(record.runningStep(workflow)).toBeUndefined();
    record.openStep("implement-outline", { harness: "claude", id: "i1" });
    expect(record.runningStep(workflow)).toMatchObject({ name: "implement-outline", pane: "block:1" });

    record.recordRetained("block:1", "pr");
    expect(record.runningStep(workflow)).toBeUndefined();
  });

  test("a manual rerun does not take over the earlier supervised occurrence's recovery priority", () => {
    using folder = tempDir();
    const record = create(folder.path);
    const name = "research";
    const pane = "block:runner";
    const session = { harness: "claude", id: "s" } as const;
    const workflow = record.resolved(settings);
    record.takeRunner(pane, () => null);
    record.openStep(name, session, { pane });
    expect(record.supervisedStep(workflow)?.name).toBe(name);
    expect(record.runningStep(workflow)?.name).toBe(name);

    record.finishStep(name);
    record.openStep(name, { ...session, id: "manual" });
    expect(record.runner?.step).toBe(name);
    expect(record.supervisedStep(workflow)?.name).toBe("research-questions");
    expect(record.runningStep(workflow)).toBeUndefined();
    const { token } = record.progress(name).holdTarget();
    expect(() => record.progress(name).hold(token, true)).toThrow("no live supervised runner");

    record.releaseRunner(pane);
    expect(record.supervisedStep(workflow)?.name).toBe("research-questions");
  });

  test("a runner that exits gives up its place unless another took it, and then runs no step", () => {
    using folder = tempDir();
    const record = create(folder.path);
    for (const name of ["research-questions", "research", "tdd", "structure-outline"]) record.finishStep(name);
    record.takeRunner("block:2", () => null);
    record.releaseRunner("block:1");
    expect(record.runner?.pane).toBe("block:2");
    record.releaseRunner("block:2");
    expect(record.runner).toBeUndefined();
    expect(record.runningStep(record.resolved(settings))).toBeUndefined();
  });

  test("a step's new session forgets the pane its old one was reopened in, and its resumption keeps it", () => {
    using folder = tempDir();
    const record = create(folder.path);
    record.openStep("research", { harness: "claude", id: "r1" });
    record.finishStep("research");
    record.recordReopened("research", "block:2");

    record.openStep("research", { harness: "claude", id: "r1" });
    expect(TaskRecord.open(folder.path)?.reopenedPane("research")).toBe("block:2");
    record.openStep("research", { harness: "claude" });
    expect(TaskRecord.open(folder.path)?.reopenedPane("research")).toBeUndefined();
  });

  test("a retarget keeps the part of the target another process changed meanwhile", () => {
    using folder = tempDir();
    const stale = TaskRecord.create(folder.path, TARGET, settings)!;
    TaskRecord.open(folder.path)!.retarget({ workflow: "direct" }, settings);

    stale.retarget({ profile: "claude" }, settings);
    expect(TaskRecord.open(folder.path)?.workflow).toBe("direct");
  });
});
