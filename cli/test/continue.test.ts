// Continuing a task on another workflow with `keylight step open --workflow`:
// below the finished run's retained pane while it is live, which then closes,
// or beside the supervisor once it has gone.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings, resolveWorkflow } from "../settings";
import { banners, done, readRecord, writeRecord } from "./run-support";
import { delivers, SUPERVISOR, supervised } from "./supervised-support";
import { atTerminal, eventually, keylight, scopedEnv, type TempRepo, tempRepo } from "./support";

const RESEARCH = "defaults: { workflow: research }\n";

/** The task on the research workflow with both steps done and their sessions recorded. */
function researched(repo: TempRepo) {
  writeRecord(
    repo,
    { "research-questions": { harness: "claude", session: "q1" }, research: { harness: "claude", session: "r1" } },
    { workflow: "research" },
  );
}

describe.serial("continuing a finished research task", () => {
  test("opens the next workflow's first step below the retained research pane, which closes once it starts", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: delivers("02-research-demo.md", { awaitCue: "never" }) }],
      grill: [{ session: [{ hook: "prompt" }, { awaitCue: "never" }] }],
    });

    await keylight("step", "open");
    await eventually(() => readRecord(repo).retained, "research's session to be retained");
    expect(readRecord(repo).retained).toEqual({ pane: "block:fake-2", step: "research" });
    const sessions = () => ["research-questions", "research"].map((step) => readRecord(repo).step(step)?.session);
    const before = sessions();
    expect(before.every((session) => session?.id)).toBe(true);
    expect(await keylight("task", "wait")).toMatchObject({ stdout: "demo: the research workflow is finished.\n" });

    expect(await keylight("step", "open", "--workflow", "direct")).toEqual({
      code: 0,
      stdout:
        "demo continues on the direct workflow, its done steps kept.\n" +
        "Opened grill below research, whose session closes once grill starts.\n",
      stderr: "",
    });
    expect(rex.splits().at(-1)).toMatchObject({
      anchor: "block:fake-2",
      side: "below",
      focus: "true",
      label: "demo · grill",
    });
    await eventually(() => !rex.alive("block:fake-2"), "the research pane to close");
    expect(readRecord(repo)).toMatchObject({ workflow: "direct", runner: { pane: "block:fake-3" } });
    expect(readRecord(repo).retained).toBeUndefined();
    expect(sessions()).toEqual(before);
    expect(readRecord(repo).isDone("research")).toBe(true);
    await eventually(() => harness.launches()[2], "grill's session to launch");
    expect(harness.launches()[2]?.argv.join(" ")).toContain(
      "When .artifacts/tasks/demo holds a research document (`NN-research-<slug>.md`), read it first and start from what it found.",
    );
    expect((await keylight("task", "wait")).stdout).toBe(
      "grill is open in pane block:fake-3 for the person to work in.\n",
    );
  }, 30_000);

  test("opens beside the supervisor once the research session has been quit", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    const { harness, rex } = fixture;
    rex.plan([{}, {}, { idle: true }]);
    harness.plan({
      "research-questions": [{ session: delivers("01-research-questions-demo.md") }],
      research: [{ session: delivers("02-research-demo.md", { awaitCue: "quit" }, { exit: 0 }) }],
    });

    await keylight("step", "open");
    await eventually(() => readRecord(repo).retained, "research's session to be retained");
    harness.cue("quit");
    await eventually(() => !rex.alive("block:fake-2"), "the research pane to close");
    await eventually(() => !readRecord(repo).retained, "the retained session to be released");

    expect((await keylight("step", "open", "--workflow", "design")).stdout).toEndWith(
      "Opened tdd in a pane on the right.\n",
    );
    expect(rex.splits().at(-1)).toMatchObject({
      anchor: SUPERVISOR,
      side: "right",
      focus: "true",
      label: "demo · tdd",
    });
  }, 30_000);
});

describe.serial("keylight step open --profile", () => {
  test("switches workflow and profile together, preserving completed steps", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    fixture.rex.plan([{ idle: true }]);
    researched(repo);
    expect((await keylight("step", "open", "--workflow", "design", "--profile", "codex")).code).toBe(0);
    const record = readRecord(repo);
    expect(record).toMatchObject({ workflow: "design", profile: "codex" });
    expect(record.isDone("research")).toBe(true);
    expect(fixture.rex.splits()[0]?.label).toBe("demo · tdd");
  });

  test("rejects unknown profiles and refuses to change a live runner's profile", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    writeRecord(repo, {}, { workflow: "research" });
    expect((await keylight("step", "open", "--profile", "missing")).stderr).toContain('no profile named "missing"');
    const runner = fixture.rex.standIn();
    readRecord(repo).takeRunner(runner, () => null);
    expect((await keylight("step", "open", "--profile", "codex")).stderr).toContain("keeps the claude profile");
    expect(readRecord(repo).profile).toBe("claude");
    expect(fixture.rex.splits()).toEqual([]);
  });
});

describe.serial("keylight step open --workflow", () => {
  test("opens the first step each workflow has left, beside the supervisor when no session is retained", async () => {
    for (const [workflow, step] of [
      ["design", "tdd"],
      ["product", "prd"],
      ["direct", "grill"],
    ] as const) {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, RESEARCH);
      fixture.rex.plan([{ idle: true }]);
      researched(repo);
      readRecord(repo).takeRunner("block:gone", () => null);
      readRecord(repo).recordRetained("block:gone", "research");

      expect((await keylight("step", "open", "--workflow", workflow)).stdout).toBe(
        `demo continues on the ${workflow} workflow, its done steps kept.\nOpened ${step} in a pane on the right.\n`,
      );
      expect(fixture.rex.splits()).toEqual([
        expect.objectContaining({ anchor: SUPERVISOR, side: "right", focus: "true", label: `demo · ${step}` }),
      ]);
      expect(readRecord(repo).workflow).toBe(workflow);
      expect(readRecord(repo).step("research")?.session).toEqual({ harness: "claude", id: "r1" });
    }
  });

  test("a continuation whose split fails is retried below the same retained pane", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    const { rex } = fixture;
    const kept = rex.standIn();
    researched(repo);
    readRecord(repo).takeRunner(kept, () => null);
    readRecord(repo).recordRetained(kept, "research");
    rex.plan([{ fail: "the window is gone" }, { idle: true }]);

    expect(await keylight("step", "open", "--workflow", "direct")).toEqual({
      code: 1,
      stdout: "demo continues on the direct workflow, its done steps kept.\n",
      stderr: "keylight: no pane could be opened for grill: rex: the window is gone\nNext:  keylight step open\n",
    });
    expect(readRecord(repo)).toMatchObject({
      workflow: "direct",
      stopped: "grill could not start: no pane could be opened: rex: the window is gone",
      retained: { pane: kept, step: "research" },
    });
    expect((await keylight("task", "wait")).stdout).toBe(
      "Stopped before grill: grill could not start: no pane could be opened: rex: the window is gone.\nNext:  keylight step open\n",
    );

    expect((await keylight("step", "open")).stdout).toBe(
      "Opened grill below research, whose session closes once grill starts.\n",
    );
    expect(rex.splits().map(({ anchor, side }) => [anchor, side])).toEqual([
      [kept, "below"],
      [kept, "below"],
    ]);
  });

  test("leaves the workflow alone while a runner is running a step, and refuses one the settings lack", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    const running = fixture.rex.standIn();
    writeRecord(repo, { "research-questions": { status: "open" } }, { workflow: "research" });
    readRecord(repo).takeRunner(running, () => null);

    expect(await keylight("step", "open", "--workflow", "design")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: demo is already running: its runner is live in pane ${running}, so it stays on the research workflow. This pane supervises it.\n`,
    });
    expect(readRecord(repo).workflow).toBe("research");
    expect(await keylight("step", "open", "--workflow", "nope")).toEqual({
      code: 1,
      stdout: "",
      stderr: 'keylight: no workflow named "nope". Known: direct, design, product, research\n',
    });
    expect(fixture.rex.splits()).toEqual([]);
  });

  test("neither moves nor opens anything when the runner finishes the workflow's last step while Rex is asked about it", async () => {
    for (const [from, last, open] of [
      ["product", "pr", ["--workflow", "design"]],
      ["research", "research", []],
    ] as const) {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, RESEARCH);
      const running = fixture.rex.standIn();
      const steps = resolveWorkflow(loadSettings(repo.configDir), from, "claude").steps.map(({ name }) => name);
      writeRecord(repo, { ...done(...steps), [last]: { status: "open" } }, { workflow: from });
      readRecord(repo).takeRunner(running, () => null);
      const file = join(repo.folder("demo"), ".keylight.json");
      const finished = JSON.parse(readFileSync(file, "utf8"));
      finished.steps[last].status = "done";
      Object.assign(finished, { retained: { pane: running, step: last }, supervisor: { pane: SUPERVISOR } });
      writeFileSync(`${file}.finished`, JSON.stringify(finished));
      fixture.rex.plan([{ idle: true }], [{ run: `cp '${file}.finished' '${file}'` }]);

      const workflow = open.length ? "design" : from;
      expect(await keylight("step", "open", ...open)).toEqual({
        code: 0,
        stdout: `Every step of ${workflow} is done for demo.\n`,
        stderr: "",
      });
      expect(fixture.rex.splits()).toEqual([]);
      expect(readRecord(repo).workflow).toBe(from);
      expect(readRecord(repo).runner).toBeUndefined();
    }
  });
});

describe.serial("a run on a workflow with done steps after its first unfinished one", () => {
  test("skips them when supervised, and runs them again when manual", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _terminal = atTerminal();
    using _pane = scopedEnv({ REX_BLOCK: "block:here" });
    writeRecord(repo, done("research-questions", "research", "tdd", "worktree"), { workflow: "product" });
    const ran = async (...argv: string[]) =>
      banners((await keylight("task", "run", "--dry-run", ...argv)).stdout).map((banner) => banner.split("  ")[0]);
    const rest = ["▸ prd", "▸ structure-outline", "▸ implement-outline", "▸ pr"];

    expect(await ran("--supervised")).toEqual(rest);
    expect(await ran("--supervised", "--from", "prd", "--until", "pr")).toEqual(rest);
    expect(await ran()).toEqual(["▸ prd", "▸ tdd", "▸ structure-outline", "▸ worktree", "▸ implement-outline", "▸ pr"]);
  });

  test("focuses an interactive step when the person's answer ended the step the run last concluded, past skipped ones", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, "defaults: { workflow: product }\n");
    using _pane = scopedEnv({ REX_BLOCK: "block:here" });
    using _terminal = atTerminal();
    fixture.rex.plan([{ idle: true }]);
    writeRecord(
      repo,
      { ...done("research-questions", "research", "tdd", "structure-outline"), prd: { status: "open" } },
      { workflow: "product" },
    );
    await Bun.sleep(5);
    writeFileSync(join(repo.folder("demo"), "01-prd-demo.md"), "# PRD\n");
    expect((await keylight("step", "answer", "done")).code).toBe(0);
    readRecord(repo).finishStep("prd");

    expect(await keylight("task", "run", "--supervised", "--from", "worktree", "--until", "pr")).toMatchObject({
      code: 0,
      stderr: "",
    });
    expect(fixture.rex.splits()).toEqual([
      expect.objectContaining({ side: "below", focus: "true", label: "demo · implement-outline" }),
    ]);
  }, 30_000);
});

// The retained runner in this process, so the coverage gate sees it.
describe.serial("a supervised run's retained last session", () => {
  test("ends once a runner continuing the task opens its step, not when it takes the task, and the run exits", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, RESEARCH);
    using _pane = scopedEnv({ REX_BLOCK: "block:here" });
    using _terminal = atTerminal();
    writeRecord(repo, { "research-questions": {} }, { workflow: "research" });
    fixture.harness.plan({ research: [{ session: delivers("02-research-demo.md", { awaitCue: "never" }) }] });

    const run = keylight("task", "run", "--supervised");
    await eventually(() => readRecord(repo).retained, "research's session to be retained");
    expect(readRecord(repo).retained).toEqual({ pane: "block:here", step: "research" });
    readRecord(repo).retarget({ workflow: "design" }, (await import("../settings")).loadSettings(repo.configDir));
    readRecord(repo).takeRunner("block:next", () => null);
    expect(readRecord(repo).retained).toEqual({ pane: "block:here", step: "research" });
    readRecord(repo).takeOverRetained();

    expect(await run).toMatchObject({ code: 0, stderr: "" });
    expect((await run).stdout).toEndWith("\ndemo: the research workflow is complete.\n");
    expect(readRecord(repo).runner?.pane).toBe("block:next");
  }, 30_000);
});
