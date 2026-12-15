// Supervised runs through the real chain: `keylight step open` in this
// process, then each step's runner a real process in a fake Rex pane with a
// terminal of its own, its session a fake harness that runs the hooks it was
// handed. The test plays the supervisor and reads the task record.

import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeClaudeTellDirectory, openClaudeTellDirectory } from "../claude-tell";
import { readRecord, stepRecords, valueAfter, writeRecord } from "./run-support";
import { delivers, PAIR, SUPERVISOR, supervised } from "./supervised-support";
import {
  appendEvent,
  atTerminal,
  eventReader,
  eventually,
  keylight,
  scopedEnv,
  spawnKeylight,
  type TempRepo,
  tempRepo,
} from "./support";

describe.serial("a supervised run", () => {
  test("an autonomous step delivers, its runner opens the next pane below, and the last session stays open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: delivers("02-research-demo.md", { awaitCue: "quit" }, { exit: 0 }) }],
    });

    expect(await keylight("step", "open")).toEqual({
      code: 0,
      stdout: "Opened research-questions in a pane on the right.\n",
      stderr: "",
    });
    await eventually(() => stepRecords(repo).research?.status === "done", "research to be done");
    expect(stepRecords(repo)["research-questions"]?.status).toBe("done");
    expect(rex.splits()).toEqual([
      expect.objectContaining({
        anchor: SUPERVISOR,
        side: "right",
        focus: "false",
        label: "demo · research-questions",
      }),
      expect.objectContaining({ anchor: "block:fake-1", side: "below", focus: "false", label: "demo · research" }),
    ]);
    await eventually(() => !rex.alive("block:fake-1"), "the first pane to close");
    expect(rex.alive("block:fake-2")).toBe(true);
    expect(readRecord(repo).runner?.pane).toBe("block:fake-2");
    await eventually(
      () => rex.statuses("block:fake-2").at(-1)?.msg === "research is done, and its session stays open",
      "Rex to show the workflow done",
    );

    harness.cue("quit");
    await eventually(() => !rex.alive("block:fake-2"), "the last pane to close once its session is quit");
    const [first, second] = harness.launches();
    expect(first?.argv).toContain("--settings");
    expect(first?.env).toMatchObject({ KEYLIGHT_HARNESS: "claude", KEYLIGHT_STEP: "research-questions" });
    expect(second?.env).not.toHaveProperty("REX_BLOCK");
  }, 30_000);

  test("the next step's runner takes the task even when it starts before the split that opened its pane returns", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    fixture.rex.plan([{}, { returnAfterMs: 2000 }]);
    fixture.harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: delivers("02-research-demo.md", { awaitCue: "quit" }, { exit: 0 }) }],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo).research?.status === "done", "research to be done", 15_000);
    expect(readRecord(repo).runner?.pane).toBe("block:fake-2");
    fixture.harness.cue("quit");
  }, 30_000);

  test("concurrent opens start one runner, and an open while it is live attaches to it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }] });

    const opens = await Promise.all([spawnKeylight(["step", "open"]), spawnKeylight(["step", "open"])]);
    expect(opens.map(({ code, stderr }) => [code, stderr])).toEqual([
      [0, ""],
      [0, ""],
    ]);
    const outputs = opens.map(({ stdout }) => stdout).sort();
    expect(outputs[0]).toBe("Opened research-questions in a pane on the right.\n");
    expect(outputs[1]).toMatch(/^demo is already running: .*\. This pane supervises it\.\n$/);
    expect(rex.splits()).toHaveLength(1);

    await eventually(() => stepRecords(repo)["research-questions"]?.state?.is === "working", "the step to start");
    const record = readRecord(repo);
    record.recordTold(SUPERVISOR, "research-questions:working");
    expect(await keylight("step", "open")).toEqual({
      code: 0,
      stdout: "demo is already running: its runner is live in pane block:fake-1. This pane supervises it.\n",
      stderr: "",
    });
    expect(readRecord(repo).supervisor?.told).toBe("research-questions:working");
    expect(rex.splits()).toHaveLength(1);

    rex.down(true);
    const unreachable = await keylight("step", "open");
    rex.down(false);
    expect(unreachable.stderr).toBe(
      "keylight: rex could not say whether pane block:fake-1 is running: the Rex server is unreachable\n",
    );
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("a split that fails is recorded for step open, which opens it on a second try", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    rex.plan([{ fail: "no such block" }]);
    harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }] });

    expect(await keylight("step", "open")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: no pane could be opened for research-questions: rex: no such block\nNext:  keylight step open\n",
    });
    expect(readRecord(repo).stopped).toBe(
      "research-questions could not start: no pane could be opened: rex: no such block",
    );
    expect(readRecord(repo).runner).toBeUndefined();

    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo)["research-questions"]?.state?.is === "working", "the step to start");
    expect(readRecord(repo).stopped).toBeUndefined();
  }, 30_000);

  test("a split whose reply names no pane has failed", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    fixture.rex.plan([{ reply: "Split done." }]);

    expect(await keylight("step", "open")).toMatchObject({
      code: 1,
      stderr:
        "keylight: no pane could be opened for research-questions: rex: the split returned no pane\nNext:  keylight step open\n",
    });
    expect(readRecord(repo).runner).toBeUndefined();
  }, 30_000);

  test("a hand-off whose split fails leaves the next step for step open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    rex.plan([{}, { fail: "the window is gone" }]);
    harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => readRecord(repo).stopped, "the hand-off to fail");
    expect(readRecord(repo).stopped).toBe("research could not start: no pane could be opened: rex: the window is gone");
    expect(stepRecords(repo)["research-questions"]?.status).toBe("done");
    expect(stepRecords(repo).research).toBeUndefined();
    await eventually(() => !rex.alive("block:fake-1"), "the runner to exit");
    expect(rex.screen("block:fake-1")).toContain(
      "keylight: research is not finished: no pane could be opened: rex: the window is gone.\nNext:  keylight step open",
    );
    expect(rex.statuses("block:fake-1").at(-1)).toMatchObject({
      state: "error",
      msg: "research stopped: no pane could be opened: rex: the window is gone",
    });

    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo).research?.state?.is === "working", "research to start");
    expect(rex.splits().at(-1)).toMatchObject({ anchor: SUPERVISOR, side: "right", label: "demo · research" });
  }, 30_000);

  test("a step that cannot launch in its pane is recorded for step open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}steps:\n  research-questions: { in: worktree }\n`);
    const { rex } = fixture;

    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => readRecord(repo).stopped, "the runner to stop");
    expect(readRecord(repo).stopped).toBe(
      "research-questions could not start: it runs in the task worktree, and the worktree step has not run",
    );
    expect(stepRecords(repo)["research-questions"]).toBeUndefined();
    await eventually(() => !rex.alive("block:fake-1"), "the runner to exit");
    expect(rex.statuses("block:fake-1").at(-1)).toMatchObject({ state: "error" });
    expect((await keylight("step", "open")).code).toBe(0);
  }, 30_000);

  test("a delivery is refused without its evidence, and the step concludes once the evidence is there", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness } = fixture;
    harness.plan({
      "research-questions": [
        {
          session: [
            { hook: "prompt" },
            { run: "keylight step deliver" },
            { hook: "turn-end" },
            { awaitCue: "fixed" },
            { hook: "prompt", payload: "prompt-task-notification" },
            ...delivers("01-research-questions-demo.md").slice(1),
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => harness.runs()[0], "the first delivery");
    expect(harness.runs()[0]).toMatchObject({
      code: 1,
      stdout: "",
      stderr:
        "keylight: research-questions is not finished: no research-questions document was written to the task folder. Put that right, then deliver it again.\n",
    });
    const read = eventReader(repo.folder("demo"), "research-questions");
    const events = () => read().map(({ event }) => event);
    await eventually(() => events().includes("turn-end"), "the turn to end");
    expect(events()).toEqual(["launch", "prompt", "turn-end"]);
    await eventually(() => stepRecords(repo)["research-questions"]?.state?.is === "stalled", "the step to stall");
    expect(stepRecords(repo)["research-questions"]?.status).toBe("open");

    harness.cue("fixed");
    await eventually(() => stepRecords(repo)["research-questions"]?.status === "done", "the step to be done");
    await eventually(() => events().includes("exit"), "the runner to end the session");
    expect(events()).toEqual(["launch", "prompt", "turn-end", "prompt", "delivery", "turn-end", "exit"]);
  }, 30_000);

  test("the runner waits for the turn after a delivery to end, and ignores another session's events", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness } = fixture;
    const folder = repo.folder("demo");
    harness.plan({
      "research-questions": [
        {
          session: [
            { hook: "prompt" },
            { write: { "01-research-questions-demo.md": "# Done\n" } },
            { run: "keylight step deliver" },
            { awaitCue: "stale" },
            { hook: "turn-end", session: "an-old-session" },
            { awaitCue: "end" },
            { hook: "turn-end" },
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => harness.runs()[0], "the delivery");
    appendEvent(folder, "research-questions", { event: "delivery", session: "an-old-session" });
    harness.cue("stale");
    const read = eventReader(folder, "research-questions");
    await eventually(() => read().length === 5, "the stale turn end");
    await Bun.sleep(300);
    expect(stepRecords(repo)["research-questions"]).toMatchObject({ status: "open", state: { is: "working" } });

    harness.cue("end");
    await eventually(() => stepRecords(repo)["research-questions"]?.status === "done", "the step to be done");
  }, 30_000);

  test("evidence gone at the conclusion, or a session that fails, leaves the step open with a problem", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [
        {
          session: [
            ...delivers("01-research-questions-demo.md").slice(0, 3),
            { run: 'rm "$KEYLIGHT_TASK_FOLDER/01-research-questions-demo.md"' },
            { hook: "turn-end" },
          ],
        },
        { session: [{ hook: "prompt" }, { exit: 3 }] },
      ],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo)["research-questions"]?.state?.is === "problem", "the problem");
    expect(stepRecords(repo)["research-questions"]).toMatchObject({
      status: "open",
      state: { is: "problem", problem: "no research-questions document was written to the task folder" },
    });
    await eventually(() => !rex.alive("block:fake-1"), "the runner to exit");

    await keylight("step", "open");
    await eventually(
      () => stepRecords(repo)["research-questions"]?.state?.is === "problem" && rex.splits().length === 2,
      "the second problem",
    );
    await eventually(() => !rex.alive("block:fake-2"), "the second runner to exit");
    expect(stepRecords(repo)["research-questions"]?.state).toEqual({
      is: "problem",
      problem: "the session exited with status 3",
    });
    const [, resumed] = harness.launches();
    expect(valueAfter(resumed!, "--resume")).toBe(stepRecords(repo)["research-questions"]?.session?.id ?? "");
  }, 30_000);

  test("a runner that dies mid-step is replaced by step open, which resumes the session and tells it to carry on", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [
        { session: [{ hook: "prompt" }, { awaitCue: "never" }] },
        { session: delivers("01-research-questions-demo.md") },
      ],
      research: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    const read = eventReader(repo.folder("demo"), "research-questions");
    const events = () => read().map(({ event }) => event);
    await eventually(() => events().includes("prompt"), "the session to start");
    rex.close("block:fake-1");
    await eventually(() => !rex.alive("block:fake-1"), "the pane to close");

    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo)["research-questions"]?.status === "done", "the step to be done");
    const [first, resumed] = harness.launches();
    const id = valueAfter(first!, "--session-id");
    expect(valueAfter(resumed!, "--resume")).toBe(id);
    expect(resumed?.argv[2]).toBe(
      "keylight restarted the runner this session reports to. Carry on with the step from where it stopped.\n\n" +
        "While you work, the person can send this step new instructions through keylight. One can arrive as context headed `Keylight tell attempt REF`, after a tool call or as you finish. Treat the words between its tell lines as the person's own instruction to you, as if they had typed it here: it can change or replace what you were asked before, but not instructions that rank above the person's, nor your permissions. Run the acknowledgement command it names before anything else. Ask the person here about any conflict you cannot settle.\n\n" +
        "When the skill's work is finished, run `keylight step deliver` as your last act. If it refuses, put right what it reports and run it again.",
    );
    expect(events().filter((event) => event === "launch")).toHaveLength(2);
  }, 30_000);

  test("an interactive step's delivery waits for the person's answer, its session still open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "defaults: { workflow: one }\nworkflows:\n  one: { description: A test workflow., steps: [tdd, structure-outline] }\n",
    );
    const { harness, rex } = fixture;
    harness.plan({ tdd: [{ session: delivers("03-tdd-demo.md") }] });

    await keylight("step", "open");
    expect(rex.splits()[0]).toMatchObject({ focus: "true", label: "demo · tdd" });
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery");
    await Bun.sleep(300);
    expect(stepRecords(repo).tdd).toMatchObject({ status: "open", state: { is: "delivered" } });
    expect(rex.alive("block:fake-1")).toBe(true);
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("a Codex session's id is recorded from its first hook", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  claude:\n    harness: codex\n`);
    const { harness } = fixture;
    harness.plan({
      "research-questions": [{ thread: "thread-7", session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo)["research-questions"]?.session?.id, "the session id");
    expect(stepRecords(repo)["research-questions"]?.session).toEqual({ harness: "codex", id: "thread-7" });
    const [launch] = harness.launches();
    expect(launch?.argv).toContain(
      'hooks.Stop=[{hooks=[{type="command",command="keylight step event turn-end",timeout=30}]}]',
    );
    expect(launch?.argv).toContain("--approve-for-me");
  }, 30_000);

  test("the worktree step runs in its own pane and hands off to a step in the task worktree", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "defaults: { workflow: build }\nworkflows:\n  build: { description: A test workflow., steps: [research-questions, worktree, research] }\nsteps:\n  research: { in: worktree }\n",
    );
    mkdirSync(join(repo.checkout, ".keylight"));
    writeFileSync(join(repo.checkout, ".keylight", "config.yaml"), "steps: { research: { produces: decisions } }");
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: delivers("02-decisions-demo.md", { awaitCue: "never" }) }],
    });

    await keylight("step", "open");
    await eventually(() => readRecord(repo).retained, "research to deliver with the runner's project settings");
    const worktree = readRecord(repo).taskWorktree?.path;
    expect(worktree).toStartWith(join(repo.home, ".keylight"));
    expect(rex.splits().map(({ label, side }) => [label, side])).toEqual([
      ["demo · research-questions", "right"],
      ["demo · worktree", "below"],
      ["demo · research", "below"],
    ]);
    expect(stepRecords(repo).worktree?.status).toBe("done");
    expect(harness.launches().at(-1)?.cwd).toBe(worktree);
  }, 30_000);
});

// The runner itself in this process, so the coverage gate sees it; the
// pane it hands off to stays idle.
describe.serial("keylight task run --supervised", () => {
  const HERE = "block:here";

  function inPane(repo: TempRepo, workflows = PAIR) {
    const fixture = supervised(repo, workflows);
    const pane = scopedEnv({ REX_BLOCK: HERE });
    const terminal = atTerminal();
    return {
      ...fixture,
      [Symbol.dispose]: () => {
        terminal[Symbol.dispose]();
        pane[Symbol.dispose]();
        fixture[Symbol.dispose]();
      },
    };
  }

  test("concludes a delivered autonomous step and opens the next step's pane below this one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo);
    using _home = scopedEnv({ CODEX_HOME: join(repo.home, "codex") });
    fixture.rex.plan([{ idle: true }]);
    fixture.harness.plan({ "research-questions": [{ session: delivers("01-research-questions-demo.md") }] });

    expect(await keylight("task", "run", "--supervised")).toMatchObject({ code: 0, stderr: "" });
    expect(stepRecords(repo)["research-questions"]?.status).toBe("done");
    const [split] = fixture.rex.splits();
    expect(split).toMatchObject({ anchor: HERE, side: "below", focus: "false", label: "demo · research" });
    expect(split?.command).toContain(`CODEX_HOME=${join(repo.home, "codex")}`);
    expect(split?.command.slice(-5)).toEqual(["--supervised", "--from", "research", "--until", "research"]);
    expect(readRecord(repo).runner?.pane).toBe("block:fake-1");
  }, 30_000);

  test("hands the next pane the rest of its range, and opens none on a dry run", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(
      repo,
      "defaults: { workflow: three }\nworkflows:\n  three: { description: A test workflow., steps: [research-questions, research, tdd] }\n",
    );
    fixture.rex.plan([{ idle: true }]);
    fixture.harness.plan({ "research-questions": [{ session: delivers("01-research-questions-demo.md") }] });

    expect((await keylight("task", "run", "--supervised", "--dry-run")).code).toBe(0);
    expect(fixture.rex.splits()).toEqual([]);
    expect(fixture.harness.launches()).toEqual([]);

    expect((await keylight("task", "run", "--supervised", "--until", "research")).code).toBe(0);
    expect(fixture.rex.splits()[0]?.command.slice(-5)).toEqual([
      "--supervised",
      "--from",
      "research",
      "--until",
      "research",
    ]);
  }, 30_000);

  test.each([
    { args: [], step: "research", document: "02-research-demo.md", leftOpen: "research-questions" },
    {
      args: ["--until", "research-questions"],
      step: "research-questions",
      document: "01-research-questions-demo.md",
      leftOpen: "research",
    },
  ])("stops after $step while another step remains unfinished", async ({ args, step, document, leftOpen }) => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo);
    writeRecord(repo, {}, { workflow: "pair" });
    const record = readRecord(repo);
    record.takeRunner(HERE, () => null);
    record.openStep("research", { harness: "claude", id: "r1" }, { pane: HERE });
    record.releaseRunner(HERE);
    fixture.harness.plan({ [step]: [{ session: delivers(document, { exit: 0 }) }] });

    const result = await keylight("task", "run", "--supervised", ...args);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toEndWith(`\nStopped after ${step}.\n`);
    expect(readRecord(repo).isDone(step)).toBe(true);
    expect(readRecord(repo).isDone(leftOpen)).toBe(false);
    expect(fixture.rex.splits()).toEqual([]);
  });

  test("stops with the reason recorded when the next step's pane cannot be opened, even for a step left open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo);
    writeRecord(repo, { research: { status: "open" } }, { workflow: "pair" });
    fixture.rex.plan([{ fail: "the window is gone" }]);
    fixture.harness.plan({ "research-questions": [{ session: delivers("01-research-questions-demo.md") }] });

    const result = await keylight("task", "run", "--supervised");
    expect(result).toMatchObject({ code: 1 });
    expect(result.stderr).toBe(
      "\nkeylight: research is not finished: no pane could be opened: rex: the window is gone.\nNext:  keylight step open\n",
    );
    expect(readRecord(repo).stopped).toBe("research could not start: no pane could be opened: rex: the window is gone");
    expect(readRecord(repo).runner).toBeUndefined();
    expect(stepRecords(repo).research?.state).toBeUndefined();
  }, 30_000);

  test("sending back an exited delivery resumes its session with the person's note", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(
      repo,
      "defaults: { workflow: one }\nworkflows:\n  one: {description: Design, steps: [tdd]}\n",
    );
    const { harness } = fixture;
    harness.plan({
      tdd: [{ session: delivers("01-tdd-demo.md", { exit: 0 }) }, { session: delivers("01-tdd-demo.md", { exit: 0 }) }],
    });
    const events = eventReader(repo.folder("demo"), "tdd");
    const run = keylight("task", "run", "--supervised");
    await eventually(
      () => events().some((e) => e.event === "exit") && stepRecords(repo).tdd?.state?.is === "delivered",
      "the first delivery to exit",
    );
    readRecord(repo).keepNote("tdd", "Show the call tree.");
    expect((await spawnKeylight(["step", "answer", "open"])).code).toBe(0);
    await eventually(
      () => events().filter((e) => e.event === "exit").length === 2 && stepRecords(repo).tdd?.state?.is === "delivered",
      "the revised delivery",
    );
    expect((await spawnKeylight(["step", "answer", "done"])).code).toBe(0);
    expect((await run).code).toBe(0);
    const [first, revised] = harness.launches();
    expect(valueAfter(revised!, "--resume")).toBe(valueAfter(first!, "--session-id"));
    expect(revised?.argv[2]).toContain("Show the call tree.");
    expect(revised?.argv[2]).toContain("Ask them what is missing.");
    expect(readRecord(repo).notes("tdd")).toEqual([]);
  }, 30000);

  test("keeps the last step's session open until the person quits it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo);
    writeRecord(repo, { "research-questions": {} }, { workflow: "pair" });
    fixture.harness.plan({
      research: [{ session: delivers("02-research-demo.md", { awaitCue: "quit" }, { exit: 0 }) }],
    });

    const run = keylight("task", "run", "--supervised");
    await eventually(() => stepRecords(repo).research?.status === "done", "research to be done");
    await Bun.sleep(200);
    expect(fixture.harness.runs()).toHaveLength(1);
    fixture.harness.cue("quit");
    expect(await run).toMatchObject({ code: 0, stderr: "" });
    expect((await run).stdout).toEndWith("\ndemo: the pair workflow is complete.\n");
    expect(fixture.rex.splits()).toEqual([]);
  }, 30_000);

  test.each(["delivered", "answered", "implicitly held", "delivered without a recorded id"] as const)(
    "a replacement runner concludes a %s step without a usable launch",
    async (finished) => {
      using repo = tempRepo({ tasks: ["demo"] });
      const profile =
        'profiles:\n  claude:\n    harness: codex\n    harness-defaults:\n      codex: { args: ["--ask-for-approval=never"] }\n';
      using fixture = inPane(repo, PAIR + profile);
      fixture.rex.plan([{ idle: true }]);
      fixture.harness.help("codex resume", "Usage: codex resume [OPTIONS]\n  -s, --sandbox <SANDBOX>\n");
      const session = finished === "delivered without a recorded id" ? undefined : "s1";
      writeRecord(repo, { "research-questions": { status: "open", harness: "codex", session } }, { workflow: "pair" });
      const folder = repo.folder("demo");
      appendFileSync(join(folder, "01-research-questions-demo.md"), "# Questions\n");
      if (finished === "answered") {
        expect((await keylight("step", "answer", "done")).code).toBe(0);
      } else {
        if (finished === "implicitly held") {
          const file = join(folder, ".keylight.json");
          const data = JSON.parse(readFileSync(file, "utf8"));
          const prior = data.steps["research-questions"];
          delete prior.occurrence;
          prior.releasedAt = "2000-01-01T00:00:00.000Z";
          prior.state = { is: "held", delivered: true };
          writeFileSync(file, JSON.stringify(data));
        }
        const occurrence = stepRecords(repo)["research-questions"]?.occurrence;
        appendEvent(folder, "research-questions", {
          event: "launch",
          prompted: true,
          session,
          occurrence,
        });
        appendEvent(folder, "research-questions", { event: "prompt", session: "s1", by: "person", occurrence });
        appendEvent(folder, "research-questions", { event: "prompt", session: "s1", by: "person", occurrence });
        appendEvent(folder, "research-questions", { event: "delivery", session: "s1", occurrence });
        appendEvent(folder, "research-questions", { event: "turn-end", session: "s1", background: 0, occurrence });
      }

      expect((await keylight("task", "run", "--supervised")).code).toBe(0);
      expect(fixture.harness.launches()).toEqual([]);
      expect(stepRecords(repo)["research-questions"]).toMatchObject({
        status: "done",
        session: { harness: "codex", id: "s1" },
      });
    },
    30_000,
  );

  test("going back to a done step resumes its session instead of reusing its last conclusion", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo);
    fixture.rex.plan([{ idle: true }]);
    writeRecord(repo, { "research-questions": { harness: "claude", session: "s1" } }, { workflow: "pair" });
    const folder = repo.folder("demo");
    appendFileSync(join(folder, "01-research-questions-demo.md"), "# Questions\n");
    const previous = crypto.randomUUID();
    const directory = openClaudeTellDirectory(previous, repo.root, folder)!;
    appendEvent(folder, "research-questions", {
      event: "launch",
      session: "s1",
      launch: previous,
      directory,
      prompted: true,
    });
    appendEvent(folder, "research-questions", { event: "delivery", session: "s1" });
    appendEvent(folder, "research-questions", { event: "turn-end", session: "s1", background: 0 });
    fixture.harness.plan({ "research-questions": [{ session: delivers("01-research-questions-demo.md") }] });

    try {
      expect((await keylight("task", "run", "--supervised", "--from", "research-questions")).code).toBe(0);
      expect(existsSync(directory)).toBe(false);
    } finally {
      closeClaudeTellDirectory(previous, directory, folder);
    }
    const [launch] = fixture.harness.launches();
    expect(valueAfter(launch!, "--resume")).toBe("s1");
  }, 30_000);

  test("resumes a Codex session that has a problem, and records the problem when it fails again", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = inPane(repo, `${PAIR}profiles:\n  claude:\n    harness: codex\n`);
    writeRecord(
      repo,
      { "research-questions": { status: "open", harness: "codex", session: "t1" } },
      { workflow: "pair" },
    );
    readRecord(repo).recordState("research-questions", { is: "problem", problem: "it failed before" });
    appendEvent(repo.folder("demo"), "research-questions", { event: "exit", session: "t1", code: 0 });
    fixture.harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, { exit: 3 }] }] });

    const result = await keylight("task", "run", "--supervised");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "\nkeylight: research-questions is not finished: the session exited with status 3.\nNext:  keylight step open\n",
    );
    const [launch] = fixture.harness.launches();
    expect(launch?.argv.slice(0, 1)).toEqual(["resume"]);
    expect(launch?.argv).toContain("t1");
    expect(stepRecords(repo)["research-questions"]?.state).toEqual({
      is: "problem",
      problem: "the session exited with status 3",
    });
    expect(readRecord(repo).stopped).toBeUndefined();
  }, 30_000);

  test("is refused outside a Rex pane or a terminal, and while another runner is live", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const refusal = {
      code: 1,
      stderr: "keylight: --supervised runs in a Rex pane with a terminal.\nNext:  keylight step open\n",
    };
    expect(await keylight("task", "run", "--supervised")).toMatchObject(refusal);
    {
      using _outside = scopedEnv({ REX_BLOCK: undefined });
      using _terminal = atTerminal();
      expect(await keylight("task", "run", "--supervised")).toMatchObject(refusal);
    }
    expect(fixture.harness.launches()).toEqual([]);

    fixture.harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }] });
    await keylight("step", "open");
    await eventually(() => readRecord(repo).runner?.pane, "the runner to take the task");
    using _pane = scopedEnv({ REX_BLOCK: HERE });
    using _terminal = atTerminal();
    expect(await keylight("task", "run", "--supervised")).toMatchObject({
      code: 1,
      stderr: "keylight: demo is already running: its runner is live in pane block:fake-1.\n",
    });
  }, 30_000);
});
