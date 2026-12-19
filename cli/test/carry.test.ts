// `keylight task start --carry TASK --through KIND`: a separate task that
// starts with an earlier task's documents, checked before anything is created.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../settings";
import { readRecord, writeWorkflows } from "./run-support";
import { keylight, type TempRepo, tempRepo } from "./support";

const QUESTIONS = "01-research-questions-paging.md";
const RESEARCH = "02-research-paging.md";

/** The task `first`, on `workflow`, with research questions and research written. */
async function firstTask(repo: TempRepo, workflow = "research") {
  expect(
    (await keylight("task", "start", "Page by offset", "--name", "first", "--workflow", workflow, "--no-run")).code,
  ).toBe(0);
  writeFileSync(join(repo.folder("first"), QUESTIONS), "# Questions\n");
  writeFileSync(join(repo.folder("first"), RESEARCH), "# Research\n");
  writeFileSync(join(repo.folder("first"), "03-research-paging.md"), "# Newer research\n");
}

const start = (...more: string[]) =>
  keylight("task", "start", "Page by cursor", "--name", "second", "--no-run", "--carry", "first", ...more);

const files = (repo: TempRepo, task: string) =>
  readdirSync(repo.folder(task))
    .filter((name) => !name.startsWith("."))
    .sort();

describe.serial("keylight task start --carry", () => {
  test("copies the newest document of each kind through the one named, and counts the steps they finish as done", async () => {
    using repo = tempRepo();
    await firstTask(repo);

    expect(await start("--through", "research", "--workflow", "design")).toEqual({
      code: 0,
      stdout:
        "Created task second (design workflow).\n" +
        `Carried over from first: ${QUESTIONS}, 03-research-paging.md.\n` +
        "It opens at tdd.\n",
      stderr: "",
    });
    expect(files(repo, "second")).toEqual([QUESTIONS, "03-research-paging.md", "task.md"]);
    expect(readFileSync(join(repo.folder("second"), "task.md"), "utf8")).toContain("\n# Page by cursor\n");
    const second = readRecord(repo, "second");
    expect(second.isDone("research-questions") && second.isDone("research")).toBe(true);
    expect(second.isDone("tdd")).toBe(false);
    expect(files(repo, "first")).toEqual([QUESTIONS, RESEARCH, "03-research-paging.md", "task.md"]);
    expect(readRecord(repo, "first").workflow).toBe("research");
  });

  test("a dry run copies nothing, and opens where a real start would after the documents it would carry", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    const first = files(repo, "first");

    const preview = await start("--through", "research", "--workflow", "design", "--dry-run");
    expect(preview.code).toBe(0);
    expect(preview.stdout).toStartWith(
      "Would create task second (design workflow).\n" +
        `Would carry over from first: ${QUESTIONS}, 03-research-paging.md.\n` +
        "second  design workflow · claude profile\n\n▸ tdd  ",
    );
    expect(existsSync(repo.folder("second"))).toBe(false);
    expect(existsSync(join(repo.checkout, ".artifacts/tasks/second"))).toBe(false);
    expect(files(repo, "first")).toEqual(first);

    expect((await start("--through", "research", "--workflow", "design")).stdout).toEndWith("It opens at tdd.\n");
    const run = await keylight("task", "run", "--task", "second", "--dry-run");
    const [, , ...steps] = preview.stdout.split("\n");
    expect(steps.join("\n").replace(/--session-id [\w-]+/g, "")).toBe(run.stdout.replace(/--session-id [\w-]+/g, ""));
  });

  test("a dry run refuses a document the destination already has", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    expect((await keylight("task", "link", "second")).code).toBe(0);
    writeFileSync(join(repo.folder("second"), QUESTIONS), "# Mine\n");
    expect(await start("--through", "research", "--dry-run")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: ${QUESTIONS} could not be carried over: ${join(repo.folder("second"), QUESTIONS)} already exists.\n`,
    });
    expect(files(repo, "second")).toEqual([QUESTIONS, "task.md"]);
  });

  test("carries research into a workflow that starts elsewhere, which then opens at its first step", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    expect((await start("--through", "research-questions", "--workflow", "direct")).stdout).toBe(
      `Created task second (direct workflow).\nCarried over from first: ${QUESTIONS}.\nIt opens at grill.\n`,
    );
  });

  test("carries what a task wrote under the workflow it has since moved on from", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    const first = readRecord(repo, "first");
    first.finishStep("research-questions");
    first.finishStep("research");
    first.retarget({ workflow: "direct" }, loadSettings(repo.configDir));

    expect((await start("--through", "research", "--workflow", "design")).stdout).toBe(
      `Created task second (design workflow).\nCarried over from first: ${QUESTIONS}, 03-research-paging.md.\nIt opens at tdd.\n`,
    );
    expect((await start("--through", "decisions")).stderr).toBe(
      "keylight: first has no decisions document, which its grill step writes.\n",
    );
  });

  test("places the worktree boundary where the source finished its steps, whichever workflow it is on now", async () => {
    using repo = tempRepo();
    const settings = loadSettings(repo.configDir);
    await firstTask(repo, "design");
    const first = readRecord(repo, "first");
    for (const step of ["research-questions", "research", "tdd", "structure-outline", "worktree"])
      first.finishStep(step);
    first.retarget({ workflow: "research" }, settings);
    expect((await start("--through", "research", "--workflow", "design")).code).toBe(0);

    writeWorkflows(
      repo,
      "workflows:\n  build: { description: Built without a pull request., steps: [grill, worktree, implement-decisions] }\n",
    );
    expect((await keylight("task", "start", "Again", "--name", "third", "--workflow", "direct", "--no-run")).code).toBe(
      0,
    );
    writeFileSync(join(repo.folder("third"), "01-decisions-paging.md"), "# Decisions\n");
    writeFileSync(join(repo.folder("third"), "02-pr-description-paging.md"), "# PR\n");
    const third = readRecord(repo, "third");
    for (const step of ["grill", "worktree", "implement-decisions", "review", "pr"]) third.finishStep(step);
    third.retarget({ workflow: "build" }, loadSettings(repo.configDir));
    expect(
      (await keylight("task", "start", "x", "--name", "fourth", "--carry", "third", "--through", "pr-description"))
        .stderr,
    ).toBe(
      "keylight: pr-description is written after third's worktree step, and only documents from before it can be carried. " +
        "It can carry: decisions.\n",
    );
  });

  test("carries in the order of the source's workflow, whenever it finished each step", async () => {
    using repo = tempRepo();
    const settings = loadSettings(repo.configDir);
    await firstTask(repo, "design");
    for (const kind of ["tdd", "prd", "structure-outline"])
      writeFileSync(join(repo.folder("first"), `04-${kind}-paging.md`), "#\n");
    const first = readRecord(repo, "first");
    for (const step of ["research-questions", "research", "tdd"]) first.finishStep(step);
    first.openStep("structure-outline", { harness: "claude" });
    first.retarget({ workflow: "product" }, settings);
    first.finishStep("prd");
    first.finishStep("structure-outline");
    expect((await start("--through", "prd", "--workflow", "product")).stdout).toBe(
      "Created task second (product workflow).\n" +
        `Carried over from first: ${QUESTIONS}, 03-research-paging.md, 04-prd-paging.md.\nIt opens at tdd.\n`,
    );
  });

  test("carries documents its record does not count from a source whose worktree step is done", async () => {
    using repo = tempRepo();
    await firstTask(repo, "design");
    readRecord(repo, "first").recordTaskWorktree(
      { path: repo.checkout, baseCommit: "base" },
      loadSettings(repo.configDir),
    );
    expect((await start("--through", "research", "--workflow", "design")).stdout).toBe(
      `Created task second (design workflow).\nCarried over from first: ${QUESTIONS}, 03-research-paging.md.\nIt opens at tdd.\n`,
    );
  });

  test("refuses a missing source, an unpaired option, a kind past the worktree step or one it lacks, before creating anything", async () => {
    using repo = tempRepo();
    const next = "Next:  keylight task start --help\n";
    expect(await start("--through", "research")).toEqual({
      code: 1,
      stdout: "",
      stderr: 'keylight: no task named "first" is stored for demo-repo.\nNext:  keylight task list\n',
    });
    expect(
      (await keylight("task", "start", "x", "--name", "second", "--carry", "../first", "--through", "research")).stderr,
    ).toStartWith('keylight: no task named "../first" is stored');
    expect((await keylight("task", "start", "x", "--name", "second", "--through", "research")).stderr).toBe(
      `keylight: --carry TASK and --through KIND go together: the task to carry documents from, and the last kind to carry.\n${next}`,
    );

    await firstTask(repo, "design");
    expect((await start("--through", "pr-description")).stderr).toBe(
      "keylight: pr-description is written after first's worktree step, and only documents from before it can be carried. " +
        "It can carry: research-questions, research, tdd, structure-outline.\n",
    );
    expect((await start("--through", "prd")).stderr).toBe(
      "keylight: no step of first writes a prd document. " +
        "It can carry: research-questions, research, tdd, structure-outline.\n",
    );
    expect((await start("--through", "tdd")).stderr).toBe(
      "keylight: first has no tdd document, which its tdd step writes.\n",
    );
    expect(existsSync(repo.folder("second"))).toBe(false);
  });

  test("carries a kind two steps write once", async () => {
    using repo = tempRepo();
    writeWorkflows(
      repo,
      [
        "workflows:",
        "  twice: { description: Research revised., steps: [research-questions, research, revise, tdd] }",
        "steps:",
        "  revise: { skill: kl:create-research, mode: headless, produces: research }",
        "",
      ].join("\n"),
    );
    await firstTask(repo, "twice");
    writeFileSync(join(repo.folder("first"), "04-tdd-paging.md"), "# TDD\n");
    expect((await start("--through", "tdd", "--workflow", "design")).stdout).toBe(
      "Created task second (design workflow).\n" +
        `Carried over from first: ${QUESTIONS}, 03-research-paging.md, 04-tdd-paging.md.\n` +
        "It opens at structure-outline.\n",
    );
  });

  test("refuses a task that already exists, or carrying a task into itself, before seeding, and copies nothing", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    expect((await keylight("task", "start", "Again", "--name", "second", "--no-run")).code).toBe(0);
    const exists = (task: string) => ({
      code: 1,
      stdout: "",
      stderr: `keylight: task ${task} already exists.\nNext:  keylight task run --task ${task}\n`,
    });
    expect(await start("--through", "research")).toEqual(exists("second"));
    expect(files(repo, "second")).toEqual(["task.md"]);
    expect(
      await keylight(
        "task",
        "start",
        "ABC-1",
        "--name",
        "first",
        "--no-run",
        "--carry",
        "first",
        "--through",
        "research",
      ),
    ).toEqual(exists("first"));
  });

  test("refuses an invalid or empty name before seeding from the ticket", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    for (const name of ["../first", ""]) {
      for (const carry of [["--carry", "first", "--through", "research"], []]) {
        expect(await keylight("task", "start", "ABC-1", "--name", name, "--no-run", ...carry)).toEqual({
          code: 1,
          stdout: "",
          stderr: `keylight: "${name}" is not a valid task name: use lowercase letters, digits and dashes\n`,
        });
      }
    }
  });

  test("leaves a document the destination already has as it was, and copies nothing over it", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    expect((await keylight("task", "link", "second")).code).toBe(0);
    writeFileSync(join(repo.folder("second"), QUESTIONS), "# Mine\n");

    const refused = await start("--through", "research");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toStartWith(`keylight: ${QUESTIONS} could not be carried over: `);
    expect(readFileSync(join(repo.folder("second"), QUESTIONS), "utf8")).toBe("# Mine\n");
    expect(files(repo, "second")).toEqual([QUESTIONS, "task.md"]);
    expect(existsSync(join(repo.folder("second"), ".keylight.json"))).toBe(false);
  });

  test("a copy that fails records nothing as done, and the same command then completes the task", async () => {
    using repo = tempRepo();
    await firstTask(repo);
    const unreadable = join(repo.folder("first"), "03-research-paging.md");
    chmodSync(unreadable, 0o000);
    const failed = await start("--through", "research");
    chmodSync(unreadable, 0o644);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toStartWith("keylight: 03-research-paging.md could not be carried over: ");
    expect(existsSync(join(repo.folder("second"), ".keylight.json"))).toBe(false);
    expect(files(repo, "second")).toEqual(["task.md"]);

    expect((await start("--through", "research")).code).toBe(0);
    expect(readRecord(repo, "second").isDone("research")).toBe(true);
  });
});
