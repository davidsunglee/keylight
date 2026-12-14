// Notes for later sessions: kept in order with `keylight step note`, read
// from older records that held one, and taken by the write that opens the
// session they reach, so a note kept meanwhile waits for the next one.

import { describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskRecord } from "../record";
import { loadSettings } from "../settings";
import { done, notesOf, plain, readRecord, statusFacts, stepRecords, withSteps, writeRecord } from "./run-support";
import { delivers, PAIR, supervised } from "./supervised-support";
import { atTerminal, eventually, fakeHarness, keylight, tempDir, tempRepo } from "./support";

const NOTE = "A note from the user for this step: ";
const NOTES = "Notes from the user for this step, in the order given:";
const settings = loadSettings(join(import.meta.dir, "no-such-config"));
const TARGET = { workflow: "design", profile: "claude", checkout: "/checkout" };

describe("notes in the task record", () => {
  test("a note kept as a string by an older record reads as one note, and a new one goes after it", () => {
    using folder = tempDir();
    TaskRecord.create(folder.path, TARGET, settings);
    const file = join(folder.path, ".keylight.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notes: { tdd: "Use the retry design" } }),
    );

    const record = TaskRecord.open(folder.path)!;
    expect(record.notes("tdd")).toEqual(["Use the retry design"]);
    expect(record.notes("prd")).toEqual([]);
    record.keepNote("tdd", "Keep it short");
    expect(JSON.parse(readFileSync(file, "utf8")).notes).toEqual({ tdd: ["Use the retry design", "Keep it short"] });
  });

  test("opening a step takes the notes its session carries, and one kept after they were read waits", () => {
    using folder = tempDir();
    const runner = withSteps(TaskRecord.create(folder.path, TARGET, settings)!, settings);
    runner.keepNote("tdd", "first");
    runner.keepNote("prd", "for another step");
    const carried = runner.notes("tdd");
    TaskRecord.open(folder.path)!.keepNote("tdd", "kept meanwhile");

    runner.openStep("tdd", { harness: "claude" }, { taken: carried });
    const reread = withSteps(TaskRecord.open(folder.path)!, settings);
    expect(reread.notes("tdd")).toEqual(["kept meanwhile"]);
    expect(reread.notes("prd")).toEqual(["for another step"]);

    reread.openStep("tdd", { harness: "claude" }, { taken: ["kept meanwhile"] });
    reread.openStep("prd", { harness: "claude" }, { taken: ["for another step"] });
    expect(JSON.parse(readFileSync(join(folder.path, ".keylight.json"), "utf8")).notes).toBeUndefined();
  });

  test("notes kept by processes writing while sessions open each reach one session or still wait", async () => {
    using folder = tempDir();
    const runner = withSteps(TaskRecord.create(folder.path, TARGET, settings)!, settings);
    const script = `
      const { TaskRecord } = await import(${JSON.stringify(join(import.meta.dir, "../record.ts"))});
      const record = TaskRecord.open(process.argv[1]);
      for (let i = 0; i < 20; i++) {
        const note = process.argv[2] + "-" + i;
        record.keepNote("tdd", note);
        while (TaskRecord.open(process.argv[1]).notes("tdd").includes(note)) Bun.sleepSync(1);
      }
    `;
    const writers = ["a", "b", "c"].map((name) =>
      Bun.spawn([process.execPath, "-e", script, folder.path, name], { stderr: "inherit" }),
    );
    const exited = Promise.all(writers.map((writer) => writer.exited));
    let finished = false;
    void exited.then(() => {
      finished = true;
    });
    const delivered: string[] = [];
    let opensTakingNotes = 0;
    while (!finished) {
      runner.reload();
      const carried = runner.notes("tdd");
      runner.openStep("tdd", { harness: "claude" }, { taken: carried });
      delivered.push(...carried);
      if (carried.length) opensTakingNotes++;
      await Bun.sleep(1);
    }
    expect(await exited).toEqual([0, 0, 0]);
    // Each writer keeps its next note only once an open has taken its last, so at most three notes wait at a time.
    expect(opensTakingNotes).toBeGreaterThanOrEqual(20);
    const all = [...delivered, ...TaskRecord.open(folder.path)!.notes("tdd")];
    expect(all.toSorted()).toEqual(
      ["a", "b", "c"].flatMap((name) => [...Array(20).keys()].map((i) => `${name}-${i}`)).toSorted(),
    );
    for (const name of ["a", "b", "c"]) {
      const own = all.filter((note) => note.startsWith(`${name}-`));
      expect(own).toEqual([...Array(20).keys()].map((i) => `${name}-${i}`));
    }
  });
});

describe.serial("keylight step note", () => {
  test("keeps notes in order for the next session step, shows them in status, and a manual run delivers all of them", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, done("research-questions", "research"));

    expect(await keylight("step", "note", "Use the retry design")).toEqual({
      code: 0,
      stdout: "Kept a note for tdd. Its session gets it when it opens.\n",
      stderr: "",
    });
    expect((await keylight("step", "note", "Keep it short")).stdout).toBe(
      "Kept a note for tdd. Its session gets all 2 notes waiting for it, in order, when it opens.\n",
    );
    expect((await statusFacts()).steps[2]).toMatchObject({
      step: "tdd",
      notes: ["Use the retry design", "Keep it short"],
    });

    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using _terminal = atTerminal(["1"]);
    const run = await keylight("task", "run", "--until", "tdd");
    expect(run.code).toBe(0);
    expect(plain(run.stdout)).toContain("\n  note: Use the retry design\n  note: Keep it short\n");
    expect(harness.launches()[0]?.argv[0]).toBe(`/kl:create-tdd\n\n${NOTES}\n- Use the retry design\n- Keep it short`);
    expect(notesOf(repo)).toEqual({});
  });

  test("passes over the open step and a code step by default, and takes a later session step by name", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, { ...done("research-questions", "research", "tdd"), "structure-outline": { status: "open" } });

    expect((await keylight("step", "note", "Run the review on every phase")).stdout).toBe(
      "Kept a note for implement-outline. Its session gets it when it opens.\n",
    );
    expect((await keylight("step", "note", "--step", "pr", "--", "-- mention the migration")).code).toBe(0);
    expect(notesOf(repo)).toEqual({
      "implement-outline": ["Run the review on every phase"],
      pr: ["-- mention the migration"],
    });
  });

  test("refuses a step that will not open a session, and a note that is not one quoted argument", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, { ...done("research-questions", "research"), tdd: { status: "open" } });
    const refused = async (...argv: string[]) => (await keylight("step", "note", ...argv)).stderr;
    const written = () => statSync(join(repo.folder("demo"), ".keylight.json")).ino;
    const before = written();

    expect(await refused("x", "--step", "nope")).toBe(
      'keylight: "nope" is not a step of the design workflow (research-questions, research, tdd, structure-outline, worktree, implement-outline, pr).\n',
    );
    expect(await refused("x", "--step", "worktree")).toBe(
      "keylight: worktree is a code step, and opens no session to take a note.\n",
    );
    expect(await refused("x", "--step", "research")).toBe(
      "keylight: research is done, and no session of it opens again in the run.\nNext:  keylight step reopen research --note TEXT\n",
    );
    expect(await refused("--step", "tdd", "--", "--cover the empty migration")).toBe(
      "keylight: tdd's session has opened already. Give it the instruction in its session for a manual run, or use this command for a supervised run.\nNext:  keylight step tell --task demo -- tdd '--cover the empty migration'\n",
    );
    expect(await refused(" ")).toBe('keylight: a note needs some text.\nNext:  keylight step note "TEXT"\n');
    expect(await refused("keep", "it", "short")).toBe(
      'keylight: keylight step note takes the note as one quoted argument.\nNext:  keylight step note "TEXT"\n',
    );
    expect(notesOf(repo)).toEqual({});
    expect(written()).toBe(before);

    writeRecord(
      repo,
      done("research-questions", "research", "tdd", "structure-outline", "worktree", "implement-outline", "pr"),
    );
    expect(await refused("x")).toBe("keylight: demo has no session step left to open, so nothing would take a note.\n");
  });

  test("status shows a note no session took, even once its step is done", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, done("research-questions", "research"));
    readRecord(repo).keepNote("research", "Cite the sources");
    expect((await statusFacts()).steps[1]).toMatchObject({ step: "research", notes: ["Cite the sources"] });
  });

  test("a task with no record yet gets one, and the note waits for its first session", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    expect((await keylight("step", "note", "Start from the ticket")).stdout).toBe(
      "Kept a note for research-questions. Its session gets it when it opens.\n",
    );
    expect(notesOf(repo)).toEqual({ "research-questions": ["Start from the ticket"] });
  });

  test("notes for a session a manual run resumes arrive as its first message", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, {
      ...done("research-questions", "research"),
      tdd: { status: "open", harness: "claude", session: "tdd-session" },
    });
    readRecord(repo).keepNote("tdd", "Mind the cache");
    readRecord(repo).keepNote("tdd", "And the retries");
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using _terminal = atTerminal(["1"]);

    expect((await keylight("task", "run", "--until", "tdd")).code).toBe(0);
    expect(harness.launches()[0]?.argv.slice(0, 3)).toEqual([
      "--resume",
      "tdd-session",
      `${NOTES}\n- Mind the cache\n- And the retries`,
    ]);
    expect(notesOf(repo)).toEqual({});
  });
});

describe.serial("notes in a supervised run", () => {
  const BUILD =
    "defaults: { workflow: build }\nworkflows:\n  build: { description: A test workflow., steps: [research-questions, worktree, research] }\nsteps:\n  research: { in: worktree }\n";

  test("a note kept while a step runs passes the worktree step and opens the session after it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, BUILD);
    const { harness } = fixture;
    harness.plan({
      "research-questions": [
        { session: [{ hook: "prompt" }, { awaitCue: "noted" }, ...delivers("01-research-questions-demo.md").slice(1)] },
      ],
      research: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo)["research-questions"]?.state?.is === "working", "the first step to start");
    expect((await keylight("step", "note", "Cite the sources")).stdout).toBe(
      "Kept a note for research. Its session gets it when it opens.\n",
    );
    expect((await keylight("step", "note", "Keep it short")).code).toBe(0);
    harness.cue("noted");

    const research = await eventually(() => harness.launches()[1], "research to start");
    expect(research.cwd).toBe(readRecord(repo).taskWorktree?.path ?? "the task worktree");
    expect(research.argv[0]).toContain(`\n\n${NOTES}\n- Cite the sources\n- Keep it short\n\n`);
    expect(notesOf(repo)).toEqual({});
  }, 30_000);

  test("a runner resuming a step's session gives it the step's notes before it carries on", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR);
    writeRecord(repo, { "research-questions": { status: "open", session: "q1" } }, { workflow: "pair" });
    readRecord(repo).keepNote("research-questions", "Ask about paging");
    fixture.harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }] });

    await keylight("step", "open");
    const resumed = await eventually(() => fixture.harness.launches()[0], "the session to resume");
    expect(resumed.argv.slice(0, 2)).toEqual(["--resume", "q1"]);
    expect(resumed.argv[2]).toStartWith(`${NOTE}Ask about paging\n\nkeylight restarted the runner`);
    await eventually(() => !readRecord(repo).notes("research-questions").length, "the note to be taken");
  }, 30_000);
});
