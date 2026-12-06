import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withRecordLock } from "../../core/record-lock";
import { ConfigError, TaskError } from "../errors";
import { TaskRecord } from "../record";
import { loadSettings } from "../settings";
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
    expect(record.nextStep(record.resolved(settings))?.name).toBe("research");
    expect(record.isDone("tdd")).toBe(false);
  });

  test("a change keeps what another process changed in the record meanwhile", () => {
    using folder = tempDir();
    const runner = TaskRecord.create(folder.path, TARGET, settings)!;
    const other = TaskRecord.open(folder.path)!;

    other.keepNote("tdd", "Use the retry design");
    runner.openStep("research", { harness: "claude", id: "abc" });

    const reread = TaskRecord.open(folder.path)!;
    expect(reread.notes("tdd")).toEqual(["Use the retry design"]);
    expect(reread.step("research")).toMatchObject({ status: "open", session: { harness: "claude", id: "abc" } });
  });

  test("an in-flight hold or release stays bound to the opening it resolved", () => {
    using folder = tempDir();
    const runner = TaskRecord.create(folder.path, TARGET, settings)!;
    const name = "research-questions";
    const pane = "block:runner";
    const session = { harness: "claude", id: "s" } as const;
    runner.takeRunner(pane, () => null);
    runner.openStep(name, session, { pane });
    const supervisor = TaskRecord.open(folder.path)!;
    const targeted = supervisor.step(name)!.occurrence;
    const working = () => ({ is: "working" as const });
    runner.finishStep(name);
    expect(() => supervisor.setHold(name, targeted, settings, supervisor.runner, working)).toThrow(
      "no longer the targeted open step",
    );
    runner.openStep(name, session, { pane });
    expect(runner.step(name)?.occurrence).not.toBe(targeted);
    expect(() => supervisor.setHold(name, targeted, settings, undefined, working)).toThrow(
      "no longer the targeted open step",
    );
    expect(() => supervisor.setHold(name, targeted, settings, supervisor.runner, working)).toThrow(
      "no longer the targeted open step",
    );
    expect(runner.step(name)?.heldAt).toBeUndefined();
  });

  test("the file groups each step's session and the task worktree", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    record.openStep("tdd", { harness: "codex" });
    record.recordSession("tdd", "abc");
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

  test("a change waits for the lock another process holds, and breaks one abandoned by a process that died", async () => {
    using folder = tempDir();
    TaskRecord.create(folder.path, TARGET, settings);
    const script = `
      const { withRecordLock } = await import(${JSON.stringify(join(import.meta.dir, "../../core/record-lock.ts"))});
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
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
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
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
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
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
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
    expect(() =>
      record.setHold(name, record.step(name)?.occurrence, settings, record.runner, () => ({ is: "working" })),
    ).toThrow("no live supervised runner");

    record.releaseRunner(pane);
    expect(record.supervisedStep(workflow)?.name).toBe("research-questions");
  });

  test("a runner that exits gives up its place unless another took it, and then runs no step", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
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
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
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

    stale.retarget({ profile: "default" }, settings);
    expect(TaskRecord.open(folder.path)?.workflow).toBe("direct");
  });
});

describe("tell claims belong to one supervised opening", () => {
  test("a replacement cannot change the conversation of a waiting tell", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const name = "tdd";
    const pane = "block:runner";
    const { since } = record.takeRunner(pane, () => null);
    const session = { harness: "codex", id: "original" } as const;
    record.openStep(name, session, { pane });
    const replacement = TaskRecord.open(folder.path)!;
    const occurrence = record.step(name)!.occurrence!;
    record.acceptTell(
      { step: name, occurrence, pane, since, launch: "first", session: session.id },
      "Make the revision.",
      () => true,
    );
    expect(() => replacement.openStep(name, { harness: "claude", id: "another" }, { continuing: true })).toThrow(
      "recorded codex conversation",
    );
    expect(TaskRecord.open(folder.path)?.step(name)).toMatchObject({ session, occurrence, queuedTell: true });
  });

  test.each(["resend", "dismiss"] as const)("a late observation wins the race with %s", (action) => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const name = "tdd";
    const pane = "block:runner";
    const runner = record.takeRunner(pane, () => null);
    record.openStep(name, { harness: "codex", id: "thread" }, { pane });
    const target = {
      step: name,
      occurrence: record.step(name)!.occurrence!,
      session: "thread",
      pane,
      since: runner.since,
      launch: "a",
    };
    record.acceptTell(target, "Use the sample.", () => true);
    const { ref } = record.claimTellAttempt(target, () => [])!;
    const prompt = { ...target, event: "prompt", at: "1", ref, turn: "the-turn" };
    const stop = { ...prompt, event: "turn-end", at: "2" };
    record.tellReceipt(ref, { receipt: "uncertain" });
    expect(() => record.resolveTellAttempt(name, ref, action, () => [prompt])).toThrow("has since started turn");
    expect(record.tellHistory(name)[0]).toMatchObject({ turn: prompt.turn, state: "turn started" });
    expect(record.tellHistory(name)[0]?.decision).toBeUndefined();
    expect(() => record.resolveTellAttempt(name, ref, action, () => [prompt, stop])).toThrow("turn ended");
    expect(record.step(name)?.pendingTells).toBeUndefined();
  });

  test("an uncertainty wake in flight cannot acknowledge a later turn end", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const step = "tdd";
    const pane = "block:runner";
    const since = record.takeRunner(pane, () => null).since;
    record.recordSupervisor("supervisor", () => null);
    record.openStep(step, { harness: "codex", id: "thread" }, { pane });
    const target = { step, occurrence: record.step(step)!.occurrence!, session: "thread", pane, since, launch: "a" };
    record.acceptTell(target, "Keep these words.", () => true);
    const { ref } = record.claimTellAttempt(target, () => [])!;
    const prompt = { ...target, event: "prompt", at: "1", ref, turn: "the-turn" };
    const exit = { occurrence: target.occurrence, launch: "a", event: "exit", at: "2" };
    record.tellReceipt(ref, { receipt: "uncertain" });
    const uncertain = record.claimTellReport("supervisor", ref, "uncertain")!;
    record.finishTellReport("supervisor", uncertain, true);
    record.reconcileTellEvents(step, [prompt, exit]);
    expect(record.tellHistory(step)[0]).toMatchObject({ state: "turn end uncertain", turn: prompt.turn });
    expect(record.nextTellReport).toMatchObject({ ref, outcome: "turn-end-uncertain", decisionRef: `${ref}/2` });
    expect(() => record.resolveTellAttempt(step, ref, "resend", () => [prompt, exit])).toThrow(
      `The outstanding decision is ${ref}/2`,
    );
    const missingEnd = record.claimTellReport("supervisor", ref, "turn-end-uncertain")!;
    const stop = { ...prompt, at: "3", event: "turn-end" };
    record.reconcileTellEvents(step, [prompt, exit, stop]);
    record.finishTellReport("supervisor", missingEnd, true);
    expect(record.nextTellReport).toMatchObject({ ref, outcome: "turn-ended" });
    expect(record.claimTellReport("supervisor", ref, "uncertain")).toBeUndefined();
  });

  test("only the current supervisor and opening can own an outstanding choice", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const step = "tdd";
    const pane = "runner";
    const since = record.takeRunner(pane, () => null).since;
    record.openStep(step, { harness: "codex", id: "thread" }, { pane });
    const target = { step, pane, since, occurrence: record.step(step)!.occurrence!, launch: "a", session: "thread" };
    record.acceptTell(target, "Review the sample.", () => true);
    const { ref } = record.claimTellAttempt(target, () => [])!;
    record.tellReceipt(ref, { receipt: "failed" });
    record.recordSupervisor("old", () => null);
    const oldClaim = record.claimTellReport("old", ref, "failed")!;
    expect(oldClaim.choice?.ref).toBe(ref);
    record.finishTellReport("old", oldClaim, true);
    expect(record.nextTellReport).toBeUndefined();
    record.recordSupervisor("new", () => null);
    const newClaim = record.claimTellReport("new", ref, "failed")!;
    expect(newClaim.choice?.ref).toBe(ref);
    record.recordSupervisor("newer", () => null);
    record.finishTellReport("new", newClaim, true);
    expect(record.nextTellReport?.decisionRef).toBe(ref);
    const newerClaim = record.claimTellReport("newer", ref, "failed")!;
    expect(newerClaim.choice?.words).toEqual(["Review the sample."]);
    record.finishTellReport("newer", newerClaim, false);
    record.tellReceipt(ref, { receipt: "uncertain" });
    record.openStep(step, { harness: "codex", id: "fresh" }, { pane });
    expect(record.tellHistory(step)[0]).toMatchObject({ state: "uncertain", decisionRef: undefined });
    expect(record.nextTellReport).toMatchObject({ ref, outcome: "uncertain", decisionRef: undefined });
    const current = { ...target, session: "fresh", occurrence: record.step(step)!.occurrence!, launch: "b" };
    record.acceptTell(current, "Check the new opening.", () => true);
    const retry = record.claimTellAttempt(current, () => [])!;
    record.tellReceipt(retry.ref, { receipt: "failed" });
    const question = record.claimTellReport("newer", retry.ref, "failed")!;
    record.finishTellReport("newer", question, true);
    const historical = record.claimTellReport("newer", ref, "uncertain")!;
    expect(historical.choice).toBeUndefined();
    record.finishTellReport("newer", historical, true);
    expect(record.nextTellReport).toBeUndefined();
    expect(() => record.resolveTellAttempt(step, ref, "dismiss", () => [])).toThrow("previous opening");
  });

  test("the resend claim follows an original start observed after authorization", () => {
    using folder = tempDir();
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const pane = "block:runner";
    const runner = record.takeRunner(pane, () => null);
    const step = "research";
    record.openStep(step, { harness: "codex", id: "thread" }, { pane });
    const target = {
      step,
      pane,
      occurrence: record.step(step)!.occurrence!,
      launch: "a",
      since: runner.since,
      session: "thread",
    };
    record.acceptTell(target, "First.", () => true);
    const { ref } = record.claimTellAttempt(target, () => [])!;
    record.tellReceipt(ref, { receipt: "uncertain", problem: "lost queue response" });
    const authorized = record.resolveTellAttempt(step, ref, "resend", () => []);
    record.acceptTell(target, "Second.", () => true);
    const prompt = { ...target, event: "prompt", at: "1", ref, turn: "original" };
    const matched = () => [prompt];
    expect(record.claimTellAttempt(target, matched)).toBeUndefined();
    expect(record.nextTellReport).toMatchObject({ outcome: "following", ref });
    expect(record.resolveTellAttempt(step, ref, "resend", matched)).toBe(authorized);
    expect(record.tellHistory(step)[0]?.decision).toMatchObject({ action: "resend", following: true });
    expect(record.step(step)?.activeAttempt).toBe(ref);
    const next = record.claimTellAttempt(target, () => [prompt, { ...prompt, event: "turn-end", at: "2" }]);
    expect(next?.message).toEndWith("\nSecond.");
    expect(record.tellHistory(step)[0]).toMatchObject({ ref, turn: "original", state: "turn ended" });
    expect(record.nextTellReport).toMatchObject({ outcome: "turn-ended", ref });
  });

  test("queue uncertainty survives recovery and neither a different launch nor an unrelated stop releases it", () => {
    using folder = tempDir();
    const name = "tdd";
    const pane = "block:runner";
    const record = TaskRecord.create(folder.path, TARGET, settings)!;
    const runner = record.takeRunner(pane, () => null);
    record.openStep(name, { harness: "codex", id: "thread" }, { pane });
    const occurrence = record.step(name)!.occurrence!;
    const target = { step: name, occurrence, session: "thread", pane, since: runner.since, launch: "a" };
    const words = "Ask about the fixture.";
    expect(() => record.acceptTell(target, words, () => false)).toThrow("opening changed");
    const id = record.acceptTell(target, words, () => true);
    expect(record.claimTellAttempt(target, () => undefined)).toBeUndefined();
    const attempt = record.claimTellAttempt(target, () => [])!;
    expect(record.tellHistory(name)[0]).toMatchObject({ id, state: "uncertain" });
    expect(record.claimTellAttempt(target, () => [])).toBeUndefined();
    for (const receipt of ["uncertain", "failed"] as const) {
      record.tellReceipt(attempt.ref, { receipt, problem: "queue stopped" });
      expect(record.tellHistory(name)[0]).toMatchObject({ ref: attempt.ref, state: receipt, problem: "queue stopped" });
      expect(record.step(name)?.pendingTells).toBe(true);
    }
    const replacement = TaskRecord.open(folder.path)!;
    expect(replacement.matchTell(name, occurrence, "b", "thread", attempt.ref, attempt.message)).toBeUndefined();
    expect(replacement.matchTell(name, occurrence, "a", "thread", attempt.ref, attempt.message)).toBe(attempt.ref);
    const prompt = { ...target, event: "prompt", at: "1", ref: attempt.ref, turn: "the-turn" };
    const stop = { ...target, event: "turn-end", at: "2", turn: "the-turn" };
    replacement.reconcileTellEvents(name, [prompt, { ...stop, turn: "other" }, { ...stop, launch: "b" }]);
    expect(replacement.step(name)?.pendingTells).toBe(true);
    const ended = [prompt, stop];
    expect(() =>
      replacement.recordAnswer(
        name,
        "done-stop",
        () => ended,
        () => "revision is missing",
      ),
    ).toThrow("revision is missing");
    expect(replacement.tellHistory(name)[0]).toMatchObject({ id, text: words, state: "turn ended", turn: "the-turn" });
    expect(replacement.step(name)?.pendingTells).toBeUndefined();
    replacement.recordAnswer(
      name,
      "done-stop",
      () => ended,
      () => null,
    );
    expect(() => record.acceptTell(target, words, () => true)).toThrow("already been confirmed");
    replacement.finishStep(name);
    replacement.openStep(name, { harness: "codex", id: "thread" }, { pane });
    expect(() => record.acceptTell(target, words, () => true)).toThrow("opening changed");
    expect(record.claimTellAttempt(target, () => [])).toBeUndefined();
    expect(replacement.tellHistory(name)).toHaveLength(1);
    expect(replacement.step(name)?.pendingTells).toBeUndefined();
  });
});
