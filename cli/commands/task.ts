import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Command, Entity, Invocation } from "../commands";
import type { Config } from "../config";
import type { CarrySource } from "../documents";
import { TaskError } from "../errors";
import type { TaskRecord } from "../record";
import type { RunOptions } from "../run";
import { nextLine } from "../say";
import type { ResolvedStep, Settings } from "../settings";
import type { Repo } from "../task";

import { settingsIn, TASK } from "./shared";

const RUN_OPTIONS = {
  until: { value: "STEP", about: "stop after this step" },
  "dry-run": { about: "print each step's session instead of starting it" },
  note: {
    value: "TEXT",
    about: "something for the run's first session to take into account (--note=TEXT when TEXT starts with a dash)",
  },
};

const TARGET_OPTIONS = {
  workflow: { value: "NAME", about: "the workflow, from the settings" },
  profile: { value: "NAME", about: "the profile that launches each step, from the settings" },
};

/** The options that say which task `task start` would create, which `task seed` previews. */
const NEW_TASK_OPTIONS = {
  ...TARGET_OPTIONS,
  name: { value: "TASK", about: "the task's name, instead of one proposed from the description" },
};

/** The workflow and profile a new task starts on: those named, or the settings' defaults. */
function newTaskTarget(invocation: Invocation, settings: Settings) {
  return {
    workflow: invocation.value("workflow") ?? settings.defaults.workflow,
    profile: invocation.value("profile") ?? settings.defaults.profile,
  };
}

function runOptions(invocation: Invocation, named = invocation.task): RunOptions {
  return {
    named,
    workflow: invocation.value("workflow"),
    profile: invocation.value("profile"),
    from: invocation.value("from"),
    until: invocation.value("until"),
    dryRun: invocation.has("dry-run"),
    fresh: invocation.has("fresh"),
    note: invocation.value("note"),
    supervised: invocation.has("supervised"),
  };
}

/** The task `--carry` names and the documents `--through` asks for from it, checked before anything is created. */
async function carryOver(invocation: Invocation, settings: Settings, workflow: string) {
  const [from, through] = [invocation.value("carry"), invocation.value("through")];
  if (from === undefined && through === undefined) return undefined;
  if (from === undefined || through === undefined) {
    throw new TaskError(
      `--carry TASK and --through KIND go together: the task to carry documents from, and the last kind to carry.\n${nextLine("keylight task start --help")}`,
    );
  }
  const [{ carriedDocuments }, { TaskRecord }, { resolveWorkflow }, { taskSteps }, { currentRepo, storedTaskFolder }] =
    await Promise.all([
      import("../documents"),
      import("../record"),
      import("../settings"),
      import("../step-progress"),
      import("../task"),
    ]);
  const folder = storedTaskFolder(currentRepo(), invocation.config, from);
  const record = TaskRecord.open(folder);
  // A task with no record was never run: its documents were written for the workflow being started.
  const { steps } = resolveWorkflow(
    settings,
    record?.workflow ?? workflow,
    record?.profile ?? settings.defaults.profile,
  );
  const finishedAt = (name: string) => {
    const status = record && taskSteps(record, { task: from, settings }).step(name).status();
    return status?.is === "done" ? status.changedAt : undefined;
  };
  const source = { task: from, folder, steps: record ? withEarlierSteps(record, steps, settings, finishedAt) : steps };
  return { source, documents: carriedDocuments(source, through, settings) };
}

/**
 * `steps`, the task's workflow, with each step it finished under an earlier
 * workflow placed where it finished it: before the first step not finished
 * by then.
 */
function withEarlierSteps(
  record: TaskRecord,
  steps: ResolvedStep[],
  settings: Settings,
  finishedAt: (name: string) => string | undefined,
): CarrySource["steps"] {
  const placed: CarrySource["steps"] = [...steps];
  for (const name of record.doneSteps()) {
    const step = settings.steps[name];
    if (!step || steps.some((own) => own.name === name)) continue;
    const at = finishedAt(name) ?? "";
    const later = placed.findIndex((other) => {
      const otherAt = finishedAt(other.name);
      return otherAt === undefined || otherAt > at;
    });
    placed.splice(later === -1 ? placed.length : later, 0, { name, step });
  }
  return placed;
}

const taskExists = (task: string) =>
  new TaskError(`task ${task} already exists.\n${nextLine(`keylight task run --task ${task}`)}`);

/** A task `task start` has seeded and checked, before anything of it is written. */
interface SeededTask {
  config: Config;
  settings: Settings;
  repo: Repo;
  task: string;
  target: { workflow: string; profile: string };
  carry: Awaited<ReturnType<typeof carryOver>>;
}

async function start(invocation: Invocation): Promise<number> {
  const [
    { checkTarget, TaskRecord },
    { seed, taskDescription },
    { checkTaskName, currentRepo, ensureTask, taskFolder },
    { copyDocuments },
  ] = await Promise.all([import("../record"), import("../start"), import("../task"), import("../documents")]);
  const { config } = invocation;
  const settings = await settingsIn(config);
  const repo = currentRepo();
  const target = newTaskTarget(invocation, settings);
  // Checked before seeding, which may ask Linear or a model.
  checkTarget(settings, target);
  const carry = await carryOver(invocation, settings, target.workflow);
  /** A valid name, which for a carry names a new task other than its source. */
  const checkDestination = (task: string) => {
    checkTaskName(task);
    if (carry && (task === carry.source.task || TaskRecord.open(taskFolder(repo, config, task))))
      throw taskExists(task);
  };
  const named = invocation.value("name");
  if (named !== undefined) checkDestination(named);
  const seeded = await seed(invocation.positionals.join(" "), named);
  checkDestination(seeded.task);
  const options = runOptions(invocation, seeded.task);
  if (options.dryRun) return previewStart({ config, settings, repo, task: seeded.task, target, carry }, options);
  const { folder } = ensureTask(repo, config, seeded.task, taskDescription(seeded, repo.name));
  // Copied before the record is created, which counts the leading steps they are evidence for as done.
  if (carry) copyDocuments(carry.source.folder, folder, carry.documents);
  const record = TaskRecord.create(folder, { ...target, checkout: repo.checkout }, settings);
  if (!record) throw taskExists(seeded.task);
  console.log(`Created task ${seeded.task} (${target.workflow} workflow).`);
  if (carry) {
    const opens = record.nextStep(record.resolved(settings))?.name;
    console.log(`Carried over from ${carry.source.task}: ${carry.documents.join(", ")}.`);
    console.log(opens ? `It opens at ${opens}.` : `Every step of ${target.workflow} is done.`);
  }
  if (invocation.has("no-run")) return 0;
  return continueWorkflow(config, settings, options);
}

/** Runs the dry run of a task start on the record it would write, kept in memory, with nothing written. */
async function previewStart(
  { config, settings, repo, task, target, carry }: SeededTask,
  options: RunOptions,
): Promise<number> {
  const [{ TaskRecord }, { checkTaskLink }, { checkCarryDestination }, { runWorkflow }] = await Promise.all([
    import("../record"),
    import("../task"),
    import("../documents"),
    import("../run"),
  ]);
  const { folder } = checkTaskLink(repo, config, task);
  if (carry) checkCarryDestination(folder, carry.documents);
  const record = TaskRecord.create(folder, { ...target, checkout: repo.checkout }, settings, {
    dryRun: true,
    documentsToCarry: carry?.documents,
  });
  if (!record) throw taskExists(task);
  console.log(`Would create task ${task} (${target.workflow} workflow).`);
  if (carry) console.log(`Would carry over from ${carry.source.task}: ${carry.documents.join(", ")}.`);
  return runWorkflow(config, settings, { ...options, unwrittenTask: { task, record } });
}

async function seedOnly(invocation: Invocation): Promise<number> {
  const [
    { ticketAndTitle },
    { checkTarget, TaskRecord },
    { seed, taskDescription },
    { taskSettingsBlock },
    { checkTaskName, currentRepo, taskFolder },
  ] = await Promise.all([
    import("../facts"),
    import("../record"),
    import("../start"),
    import("../task-settings"),
    import("../task"),
  ]);
  const { config } = invocation;
  const settings = await settingsIn(config);
  const repo = currentRepo();
  // Checked before seeding, which may ask Linear or a model.
  const workflow = checkTarget(settings, newTaskTarget(invocation, settings));
  const named = invocation.value("name");
  if (named !== undefined) checkTaskName(named);
  const seeded = await seed(invocation.positionals.join(" "), named, "seed");
  checkTaskName(seeded.task);
  const folder = taskFolder(repo, config, seeded.task);
  if (TaskRecord.open(folder)) throw taskExists(seeded.task);
  // A start keeps a task.md already in the folder, so the preview shows that one.
  const existing = join(folder, "task.md");
  const [identity, description] = existsSync(existing)
    ? [{ task: seeded.task, ...ticketAndTitle(folder) }, readFileSync(existing, "utf8")]
    : [seeded, taskDescription(seeded, repo.name)];
  process.stdout.write(`${taskSettingsBlock(identity, workflow, folder)}\n${description}`);
  return 0;
}

async function showSettings({ config, task: named }: Invocation): Promise<number> {
  const [
    { ticketAndTitle },
    { TaskRecord },
    { resolveWorkflow },
    { taskSettingsBlock },
    { currentRepo, currentTask, taskFolder },
  ] = await Promise.all([
    import("../facts"),
    import("../record"),
    import("../settings"),
    import("../task-settings"),
    import("../task"),
  ]);
  const settings = await settingsIn(config);
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  // A task with no record has never run: its first run starts it on the defaults.
  const workflow =
    TaskRecord.open(folder)?.resolved(settings) ??
    resolveWorkflow(settings, settings.defaults.workflow, settings.defaults.profile);
  process.stdout.write(taskSettingsBlock({ task, ...ticketAndTitle(folder) }, workflow, folder));
  return 0;
}

async function run(invocation: Invocation): Promise<number> {
  const { config } = invocation;
  return continueWorkflow(config, await settingsIn(config), runOptions(invocation));
}

async function continueWorkflow(config: Config, settings: Settings, options: RunOptions): Promise<number> {
  const [{ runWorkflow }, { ensureViewer, viewerLink }, { currentRepo, currentTask, taskFolder }] = await Promise.all([
    import("../run"),
    import("../viewer-process"),
    import("../task"),
  ]);
  // Sessions print viewer links; an agent's sandbox may not be able to start the viewer itself.
  if (!options.dryRun && !(await ensureViewer(config))) {
    const repo = currentRepo();
    console.log(`Documents: ${viewerLink(config, taskFolder(repo, config, currentTask(repo, options.named)))}`);
  }
  return runWorkflow(config, settings, options);
}

async function status({ config, task }: Invocation): Promise<number> {
  const { printStatus } = await import("../facts");
  return printStatus(config, await settingsIn(config), task);
}

async function wait({ config, task }: Invocation): Promise<number> {
  const { waitForTask } = await import("../wait");
  return waitForTask(config, await settingsIn(config), task);
}

async function worktree({ config, task }: Invocation): Promise<number> {
  const [{ TaskRecord }, { setupWorktree }, { currentRepo, currentTask, taskFolder }] = await Promise.all([
    import("../record"),
    import("../worktree"),
    import("../task"),
  ]);
  const settings = await settingsIn(config);
  const repo = currentRepo();
  const named = currentTask(repo, task);
  const created = setupWorktree(repo, config, named);
  TaskRecord.open(taskFolder(repo, config, named))?.recordTaskWorktree(
    { path: created.path, baseCommit: created.base },
    settings,
  );
  for (const note of created.notes) console.log(note);
  console.log(`worktree  ${created.path}\nbase      ${created.base}`);
  return 0;
}

async function scratch(invocation: Invocation): Promise<number> {
  const [{ addEntry, ensurePage, scratchHome }, { ensureViewer, viewerLink }] = await Promise.all([
    import("../scratch"),
    import("../viewer-process"),
  ]);
  const { config } = invocation;
  const home = scratchHome(config, invocation.task);
  if (invocation.has("folder")) {
    console.log(home.folder);
    return 0;
  }
  const entry = process.stdin.isTTY ? "" : (await Bun.stdin.text()).trim();
  const path = entry ? addEntry(home, entry) : ensurePage(home);
  await ensureViewer(config);
  console.log(viewerLink(config, path));
  return 0;
}

const commands: Record<string, Command> = {
  show: {
    summary: "the task linked to this checkout and its files",
    options: TASK,
    run: async ({ task }) => {
      const { currentRepo, showTask } = await import("../task");
      showTask(currentRepo(), task);
      return 0;
    },
  },
  list: {
    summary: "tasks stored for this repository, with each one's ticket, workflow and step, as YAML",
    run: async ({ config }) => {
      const { printTaskList } = await import("../facts");
      return printTaskList(config, await settingsIn(config));
    },
  },
  link: {
    summary: "create the task folder (or reuse it) and link it here",
    args: "<task>",
    maxArgs: 1,
    run: async ({ config, positionals }) => {
      const { currentRepo, linkTask } = await import("../task");
      linkTask(currentRepo(), config, positionals[0]);
      return 0;
    },
  },
  next: {
    summary: "path for the next numbered document, e.g. next tdd retry-policy",
    args: "<kind> <slug>",
    maxArgs: 2,
    options: TASK,
    run: async ({ task, positionals }) => {
      const { currentRepo, nextDocument } = await import("../task");
      nextDocument(currentRepo(), task, positionals[0], positionals[1]);
      return 0;
    },
  },
  seed: {
    summary: "print the settings block and task.md a ticket or description would start, creating nothing",
    args: '<ticket | "description">',
    options: NEW_TASK_OPTIONS,
    details: ["A ticket is read through LINEAR_API_KEY or, without it, a Claude Code or Codex Linear connector."],
    run: seedOnly,
  },
  start: {
    summary: "create a task and run its workflow",
    args: '<ticket | "description">',
    options: {
      ...NEW_TASK_OPTIONS,
      "no-run": { about: "create the task without running its workflow" },
      carry: { value: "TASK", about: "copy an earlier task's documents into this one, through --through" },
      through: {
        value: "KIND",
        about: "the last document kind to carry, such as research; only kinds written before the worktree step",
      },
      from: { value: "STEP", about: "begin the workflow at this step instead of its first unfinished one" },
      ...RUN_OPTIONS,
    },
    details: ["With --dry-run it creates nothing, and prints the task it would create and each step's session."],
    run: start,
  },
  run: {
    summary: "continue the task's workflow",
    options: {
      from: { value: "STEP", about: "go back to a step and resume its session" },
      fresh: { about: "start the run's first step over in a new session instead of resuming it" },
      ...RUN_OPTIONS,
      ...TARGET_OPTIONS,
      ...TASK,
      supervised: { about: "run one step in this Rex pane and open the next below it; passed by `keylight step open`" },
    },
    details: [
      "Starts at the first unfinished step. A supervised run resumes the open supervised step when it is in the requested range.",
    ],
    run,
  },
  status: { summary: "the task's steps, how far they are and what it needs, as YAML", options: TASK, run: status },
  settings: {
    summary: "the task's settings block: each step's model and effort, and those of its roles",
    options: TASK,
    details: ["A task that has not run yet shows the default workflow and profile its first run would take."],
    run: showSettings,
  },
  wait: {
    summary: "wait until the task needs something its supervisor has not been told, and print it",
    options: TASK,
    details: ["Run by the supervisor in the background, and again each time it returns. Wakes the session it runs in."],
    run: wait,
  },
  worktree: { summary: "create the task's worktree and link the task into it", options: TASK, run: worktree },
  scratch: {
    summary: "add the visual on stdin to the task's scratch page; print its link",
    options: {
      folder: { about: "print the page's folder instead (HTML artifacts go beside it)" },
      ...TASK,
    },
    run: scratch,
  },
};

export const task: Entity = {
  commands,
  note: "To see the task linked to this checkout: keylight task show",
};
