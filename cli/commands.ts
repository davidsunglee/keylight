// Every keylight command, by name. runCommand parses the arguments, finds the
// command's handler, and turns a TaskError or ConfigError into
// `keylight: <message>` on stderr and exit status 1. Handlers return their exit
// status; only the entry ends the process, apart from `serve` on SIGTERM.

import { existsSync, mkdirSync } from "node:fs";
import { startViewer } from "../viewer/server";
import { type Config, flag, loadConfig, localUrl } from "./config";
import { checkTarget, TaskRecord } from "./record";
import { gatePrompt, printStatus, type RunOptions, runWorkflow } from "./run";
import { nextLine } from "./say";
import { addEntry, ensurePage, scratchHome } from "./scratch";
import { ConfigError, loadSettings, type Settings } from "./settings";
import { seed, taskDescription } from "./start";
import { currentRepo, currentTask, ensureTask, TASK_USAGE, TaskError, taskCommand, taskFolder } from "./task";
import { ensureViewer, stopViewer, viewerLink } from "./viewer-process";
import { setupWorktree } from "./worktree";

const VALUE_FLAGS = new Set([
  "--root",
  "--port",
  "--public-url",
  "--config",
  "--task",
  "--workflow",
  "--profile",
  "--name",
  "--from",
  "--until",
  "--note",
]);

const SWITCHES = new Set(["--dry-run", "--fresh", "--no-run", "--folder", "--no-open"]);

const isValue = (rest: string[], i: number) => VALUE_FLAGS.has(rest[i - 1] ?? "");

/** The options after the command, leaving out what is a flag's value. */
function options(argv: string[]): string[] {
  return argv.slice(1).filter((arg, i, rest) => (arg.startsWith("--") || arg === "-h") && !isValue(rest, i));
}

const isKnown = (option: string) => SWITCHES.has(option) || VALUE_FLAGS.has(option.split("=")[0] ?? "");

interface Invocation {
  command: string;
  argv: string[];
  /** The arguments after the command that are neither a flag nor a flag's value. */
  positional: string[];
  /** --task, or KEYLIGHT_TASK. */
  named: string | undefined;
  /** Loaded on first use, so `help` works whatever the settings say. */
  readonly config: Config;
}

function parseInvocation(argv: string[]): Invocation {
  let config: Config | undefined;
  return {
    command: argv[0] ?? "help",
    argv,
    positional: argv.slice(1).filter((arg, i, rest) => !arg.startsWith("--") && !isValue(rest, i)),
    named: flag(argv, "task") ?? (process.env.KEYLIGHT_TASK || undefined),
    get config() {
      config ??= loadConfig(argv);
      return config;
    },
  };
}

type Handler = (invocation: Invocation) => number | Promise<number>;

const COMMANDS: Record<string, Handler> = {
  help,
  "--help": help,
  "-h": help,
  task: (invocation) => taskCommand(invocation.positional, invocation.config, invocation.named),
  start,
  run,
  status,
  gate,
  worktree,
  scratch,
  serve,
  stop,
  view: (invocation) => showLink(invocation, true),
  url: (invocation) => showLink(invocation, false),
};

/** Runs `keylight <argv>` and returns its exit status. `serve` returns while its viewer goes on listening. */
export async function runCommand(argv: string[]): Promise<number> {
  const invocation = parseInvocation(argv);
  const handler = Object.hasOwn(COMMANDS, invocation.command) ? COMMANDS[invocation.command] : undefined;
  if (!handler) return reportFailure(`unknown command "${invocation.command}".\n${nextLine("keylight help")}`);
  // A command that ignored an option it does not know would run as if the option had not been typed.
  const given = options(argv);
  if (given.includes("--help") || given.includes("-h")) return help();
  const unknown = given.find((option) => !isKnown(option));
  if (unknown) return reportFailure(`unknown option "${unknown}".\n${nextLine("keylight help")}`);
  try {
    return await handler(invocation);
  } catch (err) {
    if (err instanceof TaskError || err instanceof ConfigError) return reportFailure(err.message);
    throw err;
  }
}

function reportFailure(message: string): number {
  console.error(`keylight: ${message}`);
  return 1;
}

const RUN_USAGE = [
  'keylight start <ticket | "description">   create a task and run its workflow',
  "       [--workflow NAME] [--profile NAME] [--name TASK] [--no-run]",
  "keylight run                       continue the task's workflow from its first unfinished step",
  "       [--from STEP] [--until STEP] [--fresh] [--dry-run] [--workflow NAME] [--profile NAME]",
  "       --from goes back to a step and resumes its session; --fresh starts that step over",
  '       [--note "TEXT"]             something for the first new session to take into account',
  "keylight status                    the task's steps and how far they are",
  "keylight worktree                  create the task's worktree and link the task into it",
  "keylight gate <step> <gate>        print the prompt for a point inside a step",
  "keylight scratch                   add the visual on stdin to the task's scratch page; print its link",
  "       [--folder]                  print the page's folder instead (HTML artifacts go beside it)",
].join("\n");

function help(): number {
  console.log(
    [
      RUN_USAGE,
      "",
      TASK_USAGE,
      "",
      "keylight view [path]   open an artifact (or the task index) in the viewer",
      "keylight url  [path]   print the link without opening a browser",
      "keylight serve         run the viewer in the foreground",
      "keylight stop          stop a background viewer",
      "",
      "Options: --root DIR  --port N  --public-url URL  --config DIR  --no-open",
      "Environment: KEYLIGHT_ROOT (default ~/Artifacts), KEYLIGHT_PORT (default 4747), KEYLIGHT_PUBLIC_URL,",
      "             KEYLIGHT_CONFIG (default ~/.config/keylight; holds themes)",
    ].join("\n"),
  );
  return 0;
}

function runOptions({ argv, named }: Invocation): RunOptions {
  return {
    named,
    workflow: flag(argv, "workflow"),
    profile: flag(argv, "profile"),
    from: flag(argv, "from"),
    until: flag(argv, "until"),
    dryRun: argv.includes("--dry-run"),
    fresh: argv.includes("--fresh"),
    note: flag(argv, "note"),
  };
}

async function start(invocation: Invocation): Promise<number> {
  const { config, argv } = invocation;
  const settings = loadSettings(config.configDir);
  const options = runOptions(invocation);
  const repo = currentRepo();
  const target = { workflow: options.workflow ?? settings.default, profile: options.profile ?? settings.profile };
  // Checked before seeding, which may ask Linear or a model.
  checkTarget(settings, target);
  const seeded = await seed(invocation.positional.join(" "), flag(argv, "name"));
  const { folder } = ensureTask(repo, config, seeded.task, taskDescription(seeded, repo.name));
  if (!TaskRecord.create(folder, { ...target, checkout: repo.checkout }, settings)) {
    throw new TaskError(`task ${seeded.task} already exists.\n${nextLine(`keylight run --task ${seeded.task}`)}`);
  }
  console.log(`Created task ${seeded.task} (${target.workflow} workflow).`);
  if (argv.includes("--no-run")) return 0;
  return continueWorkflow(config, settings, { ...options, named: seeded.task });
}

function run(invocation: Invocation): Promise<number> {
  const { config } = invocation;
  return continueWorkflow(config, loadSettings(config.configDir), runOptions(invocation));
}

async function continueWorkflow(config: Config, settings: Settings, options: RunOptions): Promise<number> {
  // Sessions print viewer links; an agent's sandbox may not be able to start the viewer itself.
  if (!options.dryRun && !(await ensureViewer(config))) {
    const repo = currentRepo();
    console.log(`Documents: ${viewerLink(config, taskFolder(repo, config, currentTask(repo, options.named)))}`);
  }
  return runWorkflow(config, settings, options);
}

function status({ config, named }: Invocation): number {
  return printStatus(config, loadSettings(config.configDir), named);
}

function gate({ config, positional }: Invocation): number {
  const settings = loadSettings(config.configDir);
  const [step = process.env.KEYLIGHT_STEP, point] = positional.length > 1 ? positional : [undefined, positional[0]];
  if (!step || !point) throw new TaskError("usage: keylight gate <step> <gate>   e.g. keylight gate tdd system-design");
  console.log(gatePrompt(step, point, currentRepo().checkout, config, settings));
  return 0;
}

function worktree({ config, named }: Invocation): number {
  const settings = loadSettings(config.configDir);
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const created = setupWorktree(repo, config, task);
  TaskRecord.open(taskFolder(repo, config, task))?.recordTaskWorktree(
    { path: created.path, baseCommit: created.base },
    settings,
  );
  for (const note of created.notes) console.log(note);
  console.log(`worktree  ${created.path}\nbase      ${created.base}`);
  return 0;
}

async function scratch({ config, argv, named }: Invocation): Promise<number> {
  const home = scratchHome(config, named);
  if (argv.includes("--folder")) {
    console.log(home.folder);
    return 0;
  }
  const entry = process.stdin.isTTY ? "" : (await Bun.stdin.text()).trim();
  const path = entry ? addEntry(home, entry) : ensurePage(home);
  await ensureViewer(config);
  console.log(viewerLink(config, path));
  return 0;
}

function serve({ config }: Invocation): number {
  if (!existsSync(config.root)) throw new TaskError(`artifact root does not exist: ${config.root}`);
  const viewer = startViewer(config);
  console.log(`keylight viewer: ${localUrl(config)}  (root: ${config.root})`);
  if (config.publicUrl) console.log(`public links: ${config.publicUrl}`);
  process.on("SIGTERM", () => {
    void viewer.stop();
    process.exit(0);
  });
  return 0;
}

async function stop({ config }: Invocation): Promise<number> {
  const root = await stopViewer(config);
  console.log(root ? `Stopped the viewer for ${root}.` : "No viewer is running.");
  return 0;
}

/** `view` and `url`: print the link to a path under the root, starting the viewer when none is running. */
async function showLink(invocation: Invocation, open: boolean): Promise<number> {
  const { config, argv } = invocation;
  ensureRoot(config, argv);
  const link = viewerLink(config, invocation.positional[0]);
  const problem = await ensureViewer(config);
  if (problem && open) throw new TaskError(problem.fix ? `${problem.why}\n${nextLine(problem.fix)}` : problem.why);
  // `url` always prints the link: an agent's sandbox may block local network
  // while the viewer is running fine outside it.
  console.log(link);
  // Only a person at a terminal is told; an agent would relay the note as if it were a failure.
  if (problem && process.stderr.isTTY) {
    const rest = problem.fix
      ? nextLine(problem.fix)
      : `The link works once the viewer is running.\n${nextLine("keylight view")}`;
    console.error(`keylight: ${problem.why}\n${rest}`);
  }
  if (open && !argv.includes("--no-open")) {
    // Open the local address: the public one may only resolve from other devices.
    const local = link.replace(config.publicUrl ?? localUrl(config), localUrl(config));
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", local], {
      stdio: ["ignore", "ignore", "ignore"],
    });
  }
  return 0;
}

/** The default root is created on first use; one the user named must already exist. */
function ensureRoot(config: Config, argv: string[]) {
  if (existsSync(config.root)) return;
  const named = argv.some((a) => a === "--root" || a.startsWith("--root=")) || process.env.KEYLIGHT_ROOT;
  if (named) throw new TaskError(`artifact root does not exist: ${config.root}`);
  mkdirSync(config.root, { recursive: true });
}
