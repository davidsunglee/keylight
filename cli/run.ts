// keylight run: take a task through its workflow, a new session per session step.
//
// The runner is a foreground loop. It starts each step's session as a child
// process, waits for it to end, checks what the step was meant to leave
// behind, and starts the next. Headless steps chain on their own; an
// interactive step hands back when you quit its session.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { phaseProgress } from "../core/documents";
import type { Config } from "./config";
import { findDocument } from "./documents";
import { HARNESSES, type Harness, type Problem, type Session, type SessionRequest } from "./harness";
import { TaskRecord } from "./record";
import { ask, choose, nextLine } from "./say";
import {
  ConfigError,
  type Launch,
  loadSettings,
  type ResolvedStep,
  type ResolvedWorkflow,
  resolveWorkflow,
  type Settings,
  SKILLS_DIR,
  type Step,
} from "./settings";
import { currentRepo, currentTask, LINK_DIR, type Repo, TaskError, taskFolder } from "./task";
import { setupWorktree } from "./worktree";

export interface RunOptions {
  named?: string;
  workflow?: string;
  profile?: string;
  from?: string;
  until?: string;
  dryRun?: boolean;
  /** Start the first step in a new session even when it has one to resume. */
  fresh?: boolean;
  /** A note for the first session the run starts. */
  note?: string;
}

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const bold = (text: string) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, key: string) => values[key] ?? whole);
}

function firstFile(paths: string[]): string | null {
  const found = paths.find((path) => existsSync(path));
  return found ? readFileSync(found, "utf8").trim() : null;
}

/**
 * A prompt kept in a file: the repository's copy wins over the personal one.
 *   <repo>/.keylight/prompts/<name>.md, then <config>/prompts/<name>.md
 */
function promptFile(name: string, cwd: string, config: Config): string | null {
  return firstFile([join(cwd, ".keylight", "prompts", `${name}.md`), join(config.configDir, "prompts", `${name}.md`)]);
}

/**
 * The message for a point inside a step, e.g. the end of the TDD's system
 * design. Falls back to the copy shipped with the step's skill.
 */
export function gatePrompt(stepName: string, gate: string, cwd: string, config: Config, settings: Settings): string {
  // A keylight skill is named `kl:<folder>`; other plugins' skills ship no gate text here.
  const folder = settings.steps[stepName]?.skill?.replace(/^kl:/, "");
  const text =
    promptFile(`${stepName}.${gate}`, cwd, config) ??
    (folder ? firstFile([join(SKILLS_DIR, folder, `gate-${gate}.md`)]) : null);
  if (text === null) throw new TaskError(`no prompt for gate "${gate}" of step "${stepName}"`);
  return text;
}

const UNATTENDED =
  "Nobody is watching this session. Finish the skill without asking questions; where it tells you to wait for the user, stop and say why.";

function openingMessage(
  name: string,
  step: Step,
  harness: Harness,
  cwd: string,
  config: Config,
  values: Record<string, string>,
  note: string | undefined,
): string {
  const parts = [harness.skillInvocation(step.skill!)];
  if (step.prompt) parts.push(fill(step.prompt.trim(), values));
  const added = promptFile(name, cwd, config);
  if (added) parts.push(added);
  if (note) parts.push(`A note from the user for this step: ${note}`);
  if (step.mode === "headless") parts.push(UNATTENDED);
  return parts.join("\n\n");
}

function shellQuote(argv: string[]): string {
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(" ");
}

interface RunContext {
  repo: Repo;
  task: string;
  folder: string;
  config: Config;
  settings: Settings;
  /** The record's workflow resolved by `settings`, again whenever the settings are reloaded. */
  workflow: ResolvedWorkflow;
  record: TaskRecord;
}

/** What a step should have left behind. Returns the problem, or null when it is all there. */
function missingEvidence(step: Step, ctx: RunContext, cwd: string): string | null {
  if (step.produces && !findDocument(ctx.folder, step.produces, ctx.settings)) {
    return `no ${step.produces} document was written to the task folder`;
  }
  if (step.phases) {
    const doc = findDocument(ctx.folder, step.phases, ctx.settings);
    if (!doc) return `there is no ${step.phases} document`;
    const { total, done } = phaseProgress(readFileSync(join(ctx.folder, doc), "utf8"));
    if (!total) return `${doc} has no phases`;
    if (done < total) return `${done} of ${total} phases are marked done in ${doc}`;
  }
  if (step.check) {
    const result = Bun.spawnSync(["sh", "-c", step.check], {
      cwd,
      env: stepEnv(ctx),
      stdout: "ignore",
      stderr: "pipe",
    });
    if (result.exitCode !== 0)
      return `its check did not pass${result.stderr.length ? `: ${result.stderr.toString().trim().split("\n").at(-1)}` : ""}`;
  }
  return null;
}

function stepEnv(ctx: RunContext, name?: string): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    KEYLIGHT_TASK: ctx.task,
    KEYLIGHT_TASK_FOLDER: ctx.folder,
  };
  if (name) env.KEYLIGHT_STEP = name;
  const worktree = ctx.record.taskWorktree;
  if (worktree) {
    env.KEYLIGHT_TASK_WORKTREE = worktree.path;
    env.KEYLIGHT_BASE_COMMIT = worktree.baseCommit;
  }
  return env;
}

/** How a session step is launched, e.g. `claude · opus · headless · sub-agents haiku`. */
function sessionLabel(step: Step, launch: Launch): string {
  const session = [launch.harness, launch.model, launch.effort, step.mode].filter(Boolean).join(" · ");
  const subagents = Object.keys(HARNESSES[launch.harness].subagentEnv(launch)).length
    ? [launch.subagents?.model, launch.subagents?.effort].filter(Boolean).join(" · ")
    : "";
  return subagents ? `${session} · sub-agents ${subagents}` : session;
}

function logFile(ctx: RunContext, name: string): string {
  const dir = join(homedir(), ".keylight", "logs", ctx.repo.name, ctx.task);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
}

type Outcome = "done" | "done-stop" | "open" | Problem;

/** How a run enters a step: where it left off, back into a finished step's session, or in a new session. */
type EntryMode = "resume" | "reopen" | "fresh";

interface StepRun {
  dryRun: boolean;
  next: string | undefined;
  entry: EntryMode;
}

/**
 * A document on disk does not prove an interactive step is finished: its skill
 * writes a skeleton first. Only the person who quit the session knows.
 */
function askFinished(
  name: string,
  following: string | undefined,
  noteFor: string | undefined,
  ctx: RunContext,
): Answer {
  const title = (step: string) => ctx.settings.steps[step]?.title ?? step;
  const options = finishedOptions(following && title(following), noteFor !== undefined);
  const labels = options.map(([label]) => label);
  for (;;) {
    console.log();
    const typed = choose(`Is ${title(name)} complete?`, labels);
    if (typed === null) return { outcome: "open" };
    const answer = answerTo(typed, options, noteFor && title(noteFor));
    if (answer) return answer;
  }
}

/** What a typed line settles, or null when the question has to be asked again. */
function answerTo(typed: string, options: [label: string, meaning: Meaning][], noteTitle: string | undefined) {
  const picked = /^\d*$/.test(typed) ? options[Number(typed || 1) - 1]?.[1] : undefined;
  if (!picked) {
    console.log(`Type a number from 1 to ${options.length}.`);
    return null;
  }
  if (picked !== "note") return { outcome: picked } satisfies Answer;
  const note = ask(`Note for ${noteTitle}`);
  if (note === null) return { outcome: "open" } satisfies Answer;
  // An empty note is a change of mind: back to the question.
  return note ? ({ outcome: "done", note } satisfies Answer) : null;
}

type Meaning = Answer["outcome"] | "note";

/** The answers to whether a step is complete, in the order they are numbered. `following` is the next step's title. */
function finishedOptions(following: string | undefined, takesNote: boolean): [label: string, meaning: Meaning][] {
  if (!following)
    return [
      ["Yes", "done"],
      ["No", "open"],
    ];
  const note: [string, Meaning][] = takesNote ? [["Yes, send a note to the next session", "note"]] : [];
  return [[`Yes, proceed to ${following}`, "done"], ["Yes, stop for now", "done-stop"], ...note, ["No", "open"]];
}

interface Answer {
  outcome: "done" | "done-stop" | "open";
  note?: string;
}

/** The step a note given after `name` would reach: the next one that opens a new session. */
function noteTarget(name: string, ctx: RunContext): string | undefined {
  const { steps } = ctx.workflow;
  const target = steps.slice(steps.findIndex((s) => s.name === name) + 1).find(({ step }) => step.skill);
  if (!target) return undefined;
  return target.launch && resumedSession(target, target.launch, ctx, "resume") ? undefined : target.name;
}

function runWorktreeStep(name: string, ctx: RunContext, dryRun: boolean): Outcome {
  console.log(`\n${bold(`▸ ${name}`)}  ${dim("code")}`);
  if (dryRun) return "done";
  const worktree = setupWorktree(currentRepo(ctx.record.checkout), ctx.config, ctx.task);
  for (const note of worktree.notes) console.log(`  ${note}`);
  ctx.record.recordTaskWorktree({ path: worktree.path, baseCommit: worktree.base }, ctx.settings);
  return "done";
}

function resumedSession({ name, step }: ResolvedStep, launch: Launch, ctx: RunContext, entry: EntryMode) {
  const previous = ctx.record.step(name);
  // Going back to a finished step means resuming its session: a new one would write a second document.
  const open = previous?.status === "open" || entry === "reopen";
  const resumes =
    step.mode === "interactive" && open && entry !== "fresh" && previous?.session?.harness === launch.harness;
  return resumes ? previous.session?.id : undefined;
}

function sessionRequest(resolved: ResolvedStep, launch: Launch, cwd: string, ctx: RunContext, entry: EntryMode) {
  const { name, step } = resolved;
  const { record } = ctx;
  const values = {
    task: ctx.task,
    link: join(LINK_DIR, ctx.task),
    folder: ctx.folder,
    task_worktree: record.taskWorktree?.path ?? "<task worktree>",
    base_commit: record.taskWorktree?.baseCommit ?? "<base commit>",
    skills: SKILLS_DIR,
  };
  const harness = HARNESSES[launch.harness];
  const note = record.note(name);
  const message = openingMessage(
    name,
    step,
    harness,
    existsSync(cwd) ? cwd : record.checkout,
    ctx.config,
    values,
    note,
  );
  const resume = resumedSession(resolved, launch, ctx, entry);
  return { name, step, launch, message, task: ctx.task, folder: ctx.folder, resume } satisfies SessionRequest;
}

function printDryRun(cwd: string, settings: Record<string, string>, session: Session) {
  console.log(dim(`  in ${cwd}`));
  const prefix = Object.entries(settings)
    .map(([key, value]) => `${key}=${value} `)
    .join("");
  console.log(`  ${prefix}${shellQuote(session.argv)}`);
}

function concludeStep(name: string, step: Step, ctx: RunContext, cwd: string, next: string | undefined): Outcome {
  const problem = missingEvidence(step, ctx, cwd);
  if (problem) return { problem };
  const asks = step.mode === "interactive" && step.confirm !== false && process.stdin.isTTY;
  const noteFor = next && noteTarget(name, ctx);
  const answer: Answer = asks ? askFinished(name, next, noteFor || undefined, ctx) : { outcome: "done" };
  // Left as started, so the next run resumes this session instead of moving on.
  if (answer.outcome === "open") return "open";
  if (answer.note && noteFor) ctx.record.keepNote(noteFor, answer.note);
  ctx.record.finishStep(name);
  return answer.outcome;
}

/** Why a step that runs in the task worktree cannot start. */
function worktreeProblem(record: TaskRecord): Problem | null {
  const state = record.taskWorktreeState();
  if (state === "absent") return { problem: `it runs in the task worktree, and the worktree step has not run` };
  if (state === "present") return null;
  return {
    problem: `it runs in the task worktree, which is no longer at ${record.taskWorktree?.path}`,
    next: "keylight worktree",
  };
}

async function runStep(resolved: ResolvedStep, ctx: RunContext, run: StepRun): Promise<Outcome> {
  const { name, step, launch } = resolved;
  if (step.code === "worktree") return runWorktreeStep(name, ctx, run.dryRun);
  if (!launch) return { problem: resolved.problem ?? "it has no launch" };

  const inWorktree = step.in === "worktree";
  const missing = inWorktree && !run.dryRun ? worktreeProblem(ctx.record) : null;
  if (missing) return missing;
  const cwd = inWorktree ? (ctx.record.taskWorktree?.path ?? "<task worktree>") : ctx.record.checkout;
  const request = sessionRequest(resolved, launch, cwd, ctx, run.entry);
  const harness = HARNESSES[launch.harness];
  const session = harness.sessionCommand(request);
  const settings = harness.subagentEnv(launch);

  console.log(`\n${bold(`▸ ${name}`)}  ${dim(sessionLabel(step, launch) + (request.resume ? " · resuming" : ""))}`);
  const note = ctx.record.note(name);
  if (note && !request.resume) console.log(dim(`  note: ${note}`));
  if (run.dryRun) {
    printDryRun(cwd, settings, session);
    return "done";
  }

  ctx.record.openStep(name, { harness: launch.harness, id: session.id });
  const problem = await harness.runSession(session, {
    cwd,
    env: { ...stepEnv(ctx, name), ...settings },
    headless: step.mode === "headless",
    log: () => logFile(ctx, name),
    onSessionFound: (id) => id && ctx.record.recordSession(name, id),
  });
  return problem ?? concludeStep(name, step, ctx, cwd, run.next);
}

function runContext(config: Config, settings: Settings, options: RunOptions): RunContext {
  const repo = currentRepo();
  const task = currentTask(repo, options.named);
  const folder = taskFolder(repo, config, task);
  const record = TaskRecord.openOrCreate(
    folder,
    { checkout: repo.checkout, workflow: options.workflow, profile: options.profile },
    settings,
    { dryRun: options.dryRun },
  );
  return { repo, task, folder, config, settings, workflow: record.resolved(settings), record };
}

interface StepRange {
  steps: string[];
  /** The step the run stops after: --until, or the workflow's last. */
  last: string;
  endsWorkflow: boolean;
}

/**
 * The steps from --from, or the first unfinished one, through --until. Null
 * when every step is done and no --from is given.
 */
function stepRange(ctx: RunContext, options: RunOptions): StepRange | null {
  const steps = ctx.workflow.steps.map(({ name }) => name);
  for (const flagged of [options.from, options.until]) {
    if (flagged && !steps.includes(flagged))
      throw new TaskError(`"${flagged}" is not a step of the ${ctx.record.workflow} workflow (${steps.join(", ")})`);
  }
  const first = options.from ?? ctx.record.nextStep(ctx.settings);
  if (first === undefined) return null;
  const start = steps.indexOf(first);
  const end = options.until ? steps.indexOf(options.until) : steps.length - 1;
  return { steps: steps.slice(start, end + 1), last: steps[end]!, endsWorkflow: end === steps.length - 1 };
}

/**
 * A run can last hours: read the settings again, so an edit to a profile or step applies from the next step on.
 * Returns the step as the settings in use resolve it.
 */
function reloadSettings(ctx: RunContext, name: string): ResolvedStep {
  try {
    const latest = loadSettings(ctx.config.configDir);
    if (latest.workflows[ctx.record.workflow]?.includes(name)) {
      ctx.settings = latest;
      ctx.workflow = resolveWorkflow(latest, ctx.record.workflow, ctx.record.profile);
    }
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`keylight: keeping the settings already loaded: ${err.message}`);
  }
  return ctx.workflow.steps.find((s) => s.name === name)!;
}

function entryMode(first: boolean, options: RunOptions): EntryMode {
  if (first && options.fresh) return "fresh";
  return first && options.from ? "reopen" : "resume";
}

/** Says why the run stopped short, and returns the exit status. */
function reportStop(step: string, outcome: Exclude<Outcome, "done">, next: string | undefined): number {
  if (outcome === "open") {
    console.log(`${step} is left open.\n${nextLine("keylight run")}`);
    return 0;
  }
  if (outcome === "done-stop") {
    console.log(`Stopped before ${next}.\n${nextLine("keylight run")}`);
    return 0;
  }
  const why = /[.!?]$/.test(outcome.problem) ? outcome.problem : `${outcome.problem}.`;
  console.error(
    [
      `\nkeylight: ${step} is not finished: ${why}`,
      ...(outcome.details ?? []),
      nextLine(outcome.next ?? "keylight run"),
    ].join("\n"),
  );
  return 1;
}

/** The command that gives a task a profile the settings define, for one whose own has gone from them. */
function profileFix(settings: Settings): string {
  return nextLine(`keylight run --profile ${settings.profile}`);
}

/** Refuses a run with a step in its range that cannot launch, before any step starts. */
function checkLaunches(ctx: RunContext, range: StepRange) {
  const { workflow } = ctx;
  if (workflow.unknownProfile) throw new TaskError(`${workflow.unknownProfile}\n${profileFix(ctx.settings)}`);
  const problem = workflow.steps.find(({ name, problem }) => problem && range.steps.includes(name))?.problem;
  if (problem) throw new ConfigError(problem);
}

/** Keeps --note for the first session the run starts, which must be a new one: a resumed session takes no opening message. */
function takeNote(ctx: RunContext, range: StepRange, options: RunOptions) {
  const inRange = ctx.workflow.steps.filter(({ name }) => range.steps.includes(name));
  const index = inRange.findIndex(({ step }) => step.skill);
  const target = inRange[index];
  if (!target) throw new TaskError("--note needs a step that starts a session, and this run has none");
  if (target.launch && resumedSession(target, target.launch, ctx, entryMode(index === 0, options)))
    throw new TaskError(
      `${target.name} resumes its session, which takes no opening message: type the note there, or add --fresh to start ${target.name} over`,
    );
  ctx.record.keepNote(target.name, options.note!);
}

export async function runWorkflow(config: Config, settings: Settings, options: RunOptions): Promise<number> {
  const ctx = runContext(config, settings, options);
  const range = stepRange(ctx, options);
  if (!range) {
    console.log(`Every step of ${ctx.record.workflow} is done for ${ctx.task}.`);
    return 0;
  }
  checkLaunches(ctx, range);
  if (options.note) takeNote(ctx, range, options);
  console.log(`${bold(ctx.task)}  ${dim(`${ctx.record.workflow} workflow · ${ctx.record.profile} profile`)}`);
  for (const [index, name] of range.steps.entries()) {
    const resolved = reloadSettings(ctx, name);
    const next = range.steps[index + 1];
    const outcome = await runStep(resolved, ctx, {
      dryRun: options.dryRun ?? false,
      next,
      entry: entryMode(index === 0, options),
    });
    if (outcome !== "done") return reportStop(name, outcome, next);
  }
  if (!options.dryRun)
    console.log(
      `\n${range.endsWorkflow ? `${ctx.task}: the ${ctx.record.workflow} workflow is complete.` : `Stopped after ${range.last}.`}`,
    );
  return 0;
}

function documentNote(step: Step, folder: string, settings: Settings): string {
  const kind = step.produces ?? step.phases;
  const doc = kind ? findDocument(folder, kind, settings) : null;
  if (!doc || !step.phases) return doc ?? "";
  const { total, done } = phaseProgress(readFileSync(join(folder, doc), "utf8"));
  return total ? `${doc}  ${done}/${total} phases` : doc;
}

/**
 * What a step's status line says after its name: its document once it has started, how it will launch before.
 * A step that cannot launch leaves the line empty and adds why to `problems`.
 */
function stepSummary(
  { name, step, launch, problem }: ResolvedStep,
  record: TaskRecord,
  settings: Settings,
  problems: Set<string>,
): string {
  if (record.step(name)) return documentNote(step, record.folder, settings);
  if (step.code) return dim("code");
  if (!launch) {
    if (problem) problems.add(problem);
    return "";
  }
  return dim(sessionLabel(step, launch));
}

/** Prints the steps, and returns what in the settings kept a step's launch from being shown. */
function printSteps(record: TaskRecord, workflow: ResolvedWorkflow, settings: Settings): string[] {
  const width = Math.max(...workflow.steps.map(({ name }) => name.length));
  const problems = new Set<string>();
  let nextShown = false;
  for (const resolved of workflow.steps) {
    const { name } = resolved;
    const status = record.step(name)?.status;
    const symbol = status === "done" ? "✓" : status === "open" || !nextShown ? "▸" : "·";
    if (status !== "done") nextShown = true;
    console.log(`  ${symbol} ${name.padEnd(width)}  ${stepSummary(resolved, record, settings, problems)}`);
    const note = status === "done" ? undefined : record.note(name);
    if (note) console.log(dim(`    note: ${note}`));
  }
  return [...problems];
}

function worktreeStillNeeded(record: TaskRecord, workflow: ResolvedWorkflow): boolean {
  return workflow.steps.some(({ name, step }) => !record.isDone(name) && step.in === "worktree");
}

export function printStatus(config: Config, settings: Settings, named: string | undefined): number {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record = TaskRecord.open(folder);
  console.log(`task      ${task}`);
  if (!record) {
    console.log(`workflow  (not started)\n${nextLine("keylight run [--workflow NAME]")}`);
    return 0;
  }
  console.log(`workflow  ${record.workflow}  (profile ${record.profile})`);
  const removed = record.taskWorktreeState() === "removed";
  if (record.taskWorktree) console.log(`worktree  ${record.taskWorktree.path}${removed ? "  (removed)" : ""}`);
  const workflow = record.resolved(settings);
  const problems = printSteps(record, workflow, settings);
  console.log(`folder    ${relative(process.cwd(), folder) || "."}`);
  if (removed && worktreeStillNeeded(record, workflow)) console.log(nextLine("keylight worktree"));
  for (const problem of problems) console.log(problem);
  if (problems.length && workflow.unknownProfile) console.log(profileFix(settings));
  return 0;
}
