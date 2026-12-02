import type { Command, Entity, Invocation } from "../commands";
import type { Config } from "../config";
import { TaskError } from "../errors";
import type { RunOptions } from "../run";
import { nextLine } from "../say";
import type { Settings } from "../settings";

const settingsIn = async (config: Config) => (await import("../settings")).loadSettings(config.configDir);

const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };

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

async function start(invocation: Invocation): Promise<number> {
  const [{ checkTarget, TaskRecord }, { seed, taskDescription }, { currentRepo, ensureTask }] = await Promise.all([
    import("../record"),
    import("../start"),
    import("../task"),
  ]);
  const { config } = invocation;
  const settings = await settingsIn(config);
  const repo = currentRepo();
  const workflow = invocation.value("workflow") ?? settings.default;
  const target = { workflow, profile: invocation.value("profile") ?? settings.profile };
  // Checked before seeding, which may ask Linear or a model.
  checkTarget(settings, target);
  const seeded = await seed(invocation.positionals.join(" "), invocation.value("name"));
  const { folder } = ensureTask(repo, config, seeded.task, taskDescription(seeded, repo.name));
  if (!TaskRecord.create(folder, { ...target, checkout: repo.checkout }, settings)) {
    throw new TaskError(`task ${seeded.task} already exists.\n${nextLine(`keylight task run --task ${seeded.task}`)}`);
  }
  console.log(`Created task ${seeded.task} (${target.workflow} workflow).`);
  if (invocation.has("no-run")) return 0;
  return continueWorkflow(config, settings, runOptions(invocation, seeded.task));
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
    run: async ({ config, task }) => {
      const { currentRepo, currentTask, printTask } = await import("../task");
      const repo = currentRepo();
      printTask(repo, config, currentTask(repo, task));
      return 0;
    },
  },
  list: {
    summary: "tasks stored for this repository",
    run: async ({ config }) => {
      const { currentRepo, listTasks } = await import("../task");
      listTasks(currentRepo(), config);
      return 0;
    },
  },
  link: {
    summary: "create the task folder (or reuse it) and link it here",
    args: "<task>",
    run: async ({ config, positionals }) => {
      const { currentRepo, linkTask } = await import("../task");
      linkTask(currentRepo(), config, positionals[0]);
      return 0;
    },
  },
  next: {
    summary: "path for the next numbered document, e.g. next tdd retry-policy",
    args: "<kind> <slug>",
    options: TASK,
    run: async ({ task, positionals }) => {
      const { currentRepo, nextDocument } = await import("../task");
      nextDocument(currentRepo(), task, positionals[0], positionals[1]);
      return 0;
    },
  },
  start: {
    summary: "create a task and run its workflow",
    args: '<ticket | "description">',
    options: {
      ...TARGET_OPTIONS,
      name: { value: "TASK", about: "the task's name, instead of one proposed from the description" },
      "no-run": { about: "create the task without running its workflow" },
      from: { value: "STEP", about: "begin the workflow at this step instead of its first unfinished one" },
      ...RUN_OPTIONS,
    },
    run: start,
  },
  run: {
    summary: "continue the task's workflow from its first unfinished step",
    options: {
      from: { value: "STEP", about: "go back to a step and resume its session" },
      fresh: { about: "start the run's first step over in a new session instead of resuming it" },
      ...RUN_OPTIONS,
      ...TARGET_OPTIONS,
      ...TASK,
      supervised: { about: "run one step in this Rex pane and open the next below it; passed by `keylight step open`" },
    },
    run,
  },
  status: { summary: "the task's steps, how far they are and what it needs, as YAML", options: TASK, run: status },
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
