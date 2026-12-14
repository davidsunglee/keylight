// `keylight step reopen`: a step's recorded session resumed in a further pane,
// outside the run, below the running step's pane or beside the supervisor's.
// The task's progress is the same afterwards.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lendChange, TaskRecord } from "../record";
import { done, readRecord, statusFacts, writeRecord, writeWorkflows } from "./run-support";
import { PAIR, SUPERVISOR, supervised } from "./supervised-support";
import { appendEvent, claudeGrant, eventually, keylight, scopedEnv, type TempRepo, tempRepo } from "./support";

const REOPENED =
  "keylight reopened this session for the person after its step was done. It is outside the run, so there is nothing to deliver. They ask:";

const recordFile = (repo: TempRepo) => join(repo.folder("demo"), ".keylight.json");
// biome-ignore lint/suspicious/noExplicitAny: the stored record, compared field by field
const stored = (repo: TempRepo): any => JSON.parse(readFileSync(recordFile(repo), "utf8"));

/** The task done through research, with claude's research session recorded, and tdd open. */
function researched(repo: TempRepo, harness: "claude" | "codex" = "claude") {
  writeRecord(repo, {
    "research-questions": {},
    research: { harness, session: "r1" },
    tdd: { status: "open", session: "t1" },
  });
}

describe.serial("keylight step reopen", () => {
  test("with no step running, resumes the session to the right of this pane with the message, and changes no progress", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    research: { subagents: { model: haiku } }\n`);
    const { harness, rex } = fixture;
    researched(repo);
    harness.plan({
      research: [
        {
          session: [
            { write: { "02-research-demo.md": "# Research, with the cache\n" } },
            { run: "keylight step deliver" },
            { awaitCue: "never" },
          ],
        },
      ],
    });
    const before = stored(repo);

    expect(await keylight("step", "reopen", "research", "--note", "Add the cache to the research")).toEqual({
      code: 0,
      stdout: "Reopened research's session in pane block:fake-1, on the right.\n",
      stderr: "",
    });
    const [split] = rex.splits();
    expect(split).toMatchObject({
      anchor: SUPERVISOR,
      side: "right",
      focus: "true",
      cwd: repo.checkout,
      label: "demo · research · reopened",
    });
    expect(split?.command).toContain(`KEYLIGHT_TASK_FOLDER=${repo.folder("demo")}`);

    const launch = await eventually(() => harness.launches()[0], "the session to resume");
    expect(launch.argv).toEqual([
      "--resume",
      "r1",
      `${REOPENED}\n\nAdd the cache to the research`,
      ...claudeGrant(repo.folder("demo")),
      "--model",
      "opus",
      "--effort",
      "high",
    ]);
    expect(launch).toMatchObject({ cwd: repo.checkout, env: { KEYLIGHT_TASK: "demo", KEYLIGHT_STEP: "research" } });
    expect(launch.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
    expect(launch.env).not.toHaveProperty("KEYLIGHT_HARNESS");
    const deliver = await eventually(() => harness.runs()[0], "the session's delivery");
    expect(deliver.code).toBe(1);
    expect(readFileSync(join(repo.folder("demo"), "02-research-demo.md"), "utf8")).toContain("with the cache");
    expect(stored(repo)).toEqual({ ...before, reopened: { research: "block:fake-1" } });

    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      "research's session is already open, in pane block:fake-1.\n",
    );
    expect(await keylight("step", "reopen", "research", "--note", "Main moved again")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: research's session is already open, in pane block:fake-1, so the request was not passed on: say it there.\n",
    });
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("leaves a done step's tells as recorded, even where its log has since settled them", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _fixture = supervised(repo);
    researched(repo);
    const folder = repo.folder("demo");
    const at = new Date().toISOString();
    const attempt = { ref: "a1", step: "research", occurrence: "o1", launch: "l1", session: "r1", tells: ["t1"] };
    lendChange(TaskRecord.open(folder)!, (record: { tells?: object[]; tellAttempts?: object[] }) => {
      record.tells = [{ id: "t1", at, text: "Add the cache.", step: "research", occurrence: "o1" }];
      record.tellAttempts = [{ ...attempt, receipt: "queued", turn: "turn-1" }];
    });
    appendEvent(folder, "research", {
      event: "tell-end",
      session: "r1",
      turn: "turn-1",
      outcome: "ok",
      occurrence: "o1",
      launch: "l1",
    });
    const before = stored(repo);

    expect((await keylight("step", "reopen", "research")).code).toBe(0);
    expect(stored(repo)).toEqual({ ...before, reopened: { research: "block:fake-1" } });
    expect((await statusFacts()).steps[1].tells[0]).toMatchObject({ ref: "a1", state: "turn ended" });
  }, 30_000);

  test("with a step running, opens below its pane, in the recorded harness when the profile names another", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { rex } = fixture;
    rex.plan([{ idle: true }, { idle: true }]);
    researched(repo, "codex");
    const runner = rex.standIn();
    readRecord(repo).takeRunner(runner, () => null);
    const before = stored(repo);

    expect((await keylight("step", "reopen", "research", "--note", "Why not offsets?")).stdout).toBe(
      `Reopened research's session in pane block:fake-1, below pane ${runner}.\n`,
    );
    const [split] = rex.splits();
    expect(split).toMatchObject({ anchor: runner, side: "below", focus: "true", label: "demo · research · reopened" });
    const resume = split!.command.indexOf("codex");
    expect(split?.command.slice(resume)).toEqual([
      "codex",
      "resume",
      "--approve-for-me",
      "--add-dir",
      repo.folder("demo"),
      "r1",
      `${REOPENED}\n\nWhy not offsets?`,
    ]);
    expect(stored(repo)).toEqual({ ...before, reopened: { research: "block:fake-1" } });

    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      `Reopened research's session in pane block:fake-2, below pane ${runner}.\n`,
    );
    expect(rex.splits()[1]?.command.at(-1)).toBe("r1");
  }, 30_000);

  test("reopens a Codex pr session the profile has moved to Claude Code with the Codex default", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const profile = "profiles:\n  default:\n    pr: { harness: claude, permissions: auto }\n";
    using fixture = supervised(repo, `${PAIR}${profile}`);
    const { rex } = fixture;
    rex.plan([{ idle: true }]);
    writeRecord(repo, { pr: { harness: "codex", session: "p1" } }, { taskWorktree: { path: repo.checkout } });

    await keylight("step", "reopen", "pr");
    const [split] = rex.splits();
    const resume = split!.command.indexOf("codex");
    expect(split?.command.slice(resume, resume + 3)).toEqual(["codex", "resume", "--approve-for-me"]);
  }, 30_000);

  test("reopens a recorded Codex session with explicit Codex permissions even after a harness change", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const profile = "profiles:\n  default:\n    codex: { permissions: workspace-write }\n";
    using fixture = supervised(repo, `${PAIR}${profile}`);
    fixture.rex.plan([{ idle: true }]);
    researched(repo, "codex");

    await keylight("step", "reopen", "research");
    const [split] = fixture.rex.splits();
    const resume = split!.command.indexOf("codex");
    expect(split?.command.slice(resume, resume + 4)).toEqual(["codex", "resume", "-s", "workspace-write"]);
  }, 30_000);

  test.each([
    [
      "explicit Claude with a Codex sandbox",
      '    "*": { harness: claude, permissions: read-only }\n    claude: { permissions: auto }\n',
      ["-s", "read-only"],
    ],
    ["implicit Claude with a Claude mode", '    "*": { permissions: auto }\n', ["--approve-for-me"]],
  ])(
    "reopens a Codex session under a wildcard for %s",
    async (_case, entries, permissions) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, `${PAIR}profiles:\n  profile:\n${entries}profile: profile\n`);
      fixture.rex.plan([{ idle: true }]);
      writeRecord(repo, { research: { harness: "codex", session: "r1" } }, { profile: "profile" });

      expect((await keylight("step", "reopen", "research")).code).toBe(0);
      const [split] = fixture.rex.splits();
      const resume = split!.command.indexOf("codex");
      expect(split?.command.slice(resume + 2, resume + 2 + permissions.length)).toEqual(permissions);
    },
    30_000,
  );

  test("reopens a session in the harness the profile has moved its step from without that harness's profile permissions", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const profile =
      "profiles:\n  default:\n    claude: { permissions: bypassPermissions }\n    research: { harness: codex }\n";
    using fixture = supervised(repo, `${PAIR}${profile}`);
    const { rex } = fixture;
    rex.plan([{ idle: true }]);
    researched(repo, "claude");

    await keylight("step", "reopen", "research");
    const [split] = rex.splits();
    expect(split?.command).toContain("r1");
    expect(split?.command).not.toContain("--permission-mode");
  }, 30_000);

  test("points at the pane a session is open in: the running step's and a retained one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { rex } = fixture;
    researched(repo);
    const runner = rex.standIn();
    readRecord(repo).takeRunner(runner, () => null);

    expect((await keylight("step", "reopen", "tdd")).stdout).toBe(
      `tdd's session is already open, in pane ${runner}.\n`,
    );
    readRecord(repo).recordRetained(runner, "research");
    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      `research's session is already open, in pane ${runner}.\n`,
    );
    expect(rex.splits()).toEqual([]);
  }, 30_000);

  test("after the run, opens on the right while its last session is kept, and refuses one whose task worktree is gone", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { rex } = fixture;
    rex.plan([{ idle: true }]);
    const steps = ["research-questions", "tdd", "structure-outline", "worktree"];
    const sessions = { research: "r1", "implement-outline": "i1", pr: "p1" };
    const recorded = Object.entries(sessions).map(([name, session]) => [name, { harness: "claude" as const, session }]);
    const gone = join(repo.home, "gone-worktree");
    writeRecord(repo, { ...done(...steps), ...Object.fromEntries(recorded) }, { taskWorktree: { path: gone } });
    const kept = rex.standIn();
    readRecord(repo).takeRunner(kept, () => null);
    readRecord(repo).recordRetained(kept, "pr");

    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      "Reopened research's session in pane block:fake-1, on the right.\n",
    );
    expect(rex.splits()[0]).toMatchObject({ anchor: SUPERVISOR, side: "right" });
    expect((await keylight("step", "reopen", "implement-outline")).stderr).toBe(
      `keylight: implement-outline's session cannot reopen: it runs in the task worktree, which is no longer at ${gone}.\nNext:  keylight task worktree\n`,
    );
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("opens below the runner setting up the task worktree, and gives a kept session's runner no step a run opened since", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { rex } = fixture;
    rex.plan([{ idle: true }]);
    const sessions = { research: "r1", tdd: "t1", "structure-outline": "s1" };
    const recorded = Object.entries(sessions).map(([name, session]) => [name, { harness: "claude" as const, session }]);
    writeRecord(repo, { "research-questions": {}, ...Object.fromEntries(recorded) });
    const runner = rex.standIn();
    readRecord(repo).takeRunner(runner, () => null);

    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      `Reopened research's session in pane block:fake-1, below pane ${runner}.\n`,
    );
    readRecord(repo).recordRetained(runner, "structure-outline");
    readRecord(repo).openStep("tdd", { harness: "claude", id: "t1" });
    expect((await keylight("step", "reopen", "tdd")).stderr).toBe(
      "keylight: tdd is open, and its runner resumes its session.\nNext:  keylight step open\n",
    );
    const status = await statusFacts();
    expect(status.needs).toBe("tdd is open, and no runner is running it.");
    expect(status.steps.find(({ step }: { step: string }) => step === "tdd")).not.toHaveProperty("pane");
    expect((await keylight("step", "reopen", "structure-outline")).stdout).toBe(
      `structure-outline's session is already open, in pane ${runner}.\n`,
    );
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("reopens a session of a workflow taken out of the settings once the task finished", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { rex } = fixture;
    rex.plan([{ idle: true }]);
    writeRecord(
      repo,
      { "research-questions": {}, research: { harness: "claude", session: "r1" } },
      { workflow: "pair" },
    );
    writeWorkflows(repo, "");

    expect((await keylight("step", "reopen", "research")).stdout).toBe(
      "Reopened research's session in pane block:fake-1, on the right.\n",
    );
  }, 30_000);

  test("refuses a step without a recorded session, an open step whose runner has gone, and a pane outside Rex", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    researched(repo);
    const refused = async (...argv: string[]) => (await keylight("step", "reopen", ...argv)).stderr;

    expect(await refused("research-questions")).toBe(
      'keylight: demo has no recorded session of "research-questions" to reopen.\n',
    );
    expect(await refused("nope")).toBe('keylight: demo has no recorded session of "nope" to reopen.\n');
    expect(await refused("tdd")).toBe(
      "keylight: tdd is open, and its runner resumes its session.\nNext:  keylight step open\n",
    );
    expect(await refused()).toBe(
      "keylight: keylight step reopen takes the step to reopen.\nNext:  keylight step reopen --help\n",
    );
    using _outside = scopedEnv({ REX_BLOCK: undefined });
    expect(await refused("research")).toBe(
      "keylight: keylight step reopen opens a pane beside this one, and this is not a Rex pane.\n",
    );
    expect(fixture.rex.splits()).toEqual([]);
  }, 30_000);
});
