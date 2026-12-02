// keylight task run: take a task through its workflow, a new session per session step.
//
// The runner is a foreground loop. It starts each step's session as a child
// process, waits for it to end, checks what the step was meant to leave
// behind, and starts the next. Headless steps chain on their own; an
// interactive step hands back when you quit its session.
//
// That is a manual run. A supervised run (--supervised, cli/supervised.ts)
// runs the same loop through another RunMode: every session is an ordinary
// one in a Rex pane, and the runner hands the next step to a new pane.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { phaseProgress } from "../core/documents";
import type { Config } from "./config";
import { findDocument } from "./documents";
import { ConfigError, TaskError } from "./errors";
import { type EvidenceContext, missingEvidence, stepCwd, stepEnv } from "./evidence";
import { HARNESSES, type PreparedSession, type Problem, type SessionRequest } from "./harness";
import { TaskRecord } from "./record";
import { ask, choose, nextLine, shellQuote } from "./say";
import {
  type Launch,
  loadSettings,
  type ResolvedStep,
  type ResolvedWorkflow,
  resolveWorkflow,
  type Settings,
  SKILLS_DIR,
  type Step,
} from "./settings";
import { supervisedRun } from "./supervised";
import { currentRepo, currentTask, LINK_DIR, type Repo, taskFolder } from "./task";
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
  /** Run one step in this Rex pane and hand the next to a new one. */
  supervised?: boolean;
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

const noteLine = (note: string) => `A note from the user for this step: ${note}`;

/** A new session's opening message after the skill to run. */
function openingParts(
  name: string,
  step: Step,
  cwd: string,
  config: Config,
  values: Record<string, string>,
  note: string | undefined,
): string[] {
  const parts: string[] = [];
  if (step.prompt) parts.push(fill(step.prompt.trim(), values));
  const added = promptFile(name, cwd, config);
  if (added) parts.push(added);
  if (note) parts.push(noteLine(note));
  if (step.mode === "headless") parts.push(UNATTENDED);
  return parts;
}

export interface RunContext extends EvidenceContext {
  repo: Repo;
  config: Config;
  /** The record's workflow resolved by `settings`, again whenever the settings are reloaded. */
  workflow: ResolvedWorkflow;
}

function logFile(ctx: RunContext, name: string): string {
  const dir = join(homedir(), ".keylight", "logs", ctx.repo.name, ctx.task);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
}

export type Outcome = "done" | "done-stop" | "open" | Problem;

/** How a run enters a step: where it left off, back into a finished step's session, or in a new session. */
type EntryMode = "resume" | "revisit" | "fresh";

/** A session step about to run, as a RunMode sees it. */
export interface SessionRun {
  name: string;
  step: Step;
  launch: Launch;
  cwd: string;
  session: PreparedSession;
  /** Whether the session resumes the step's recorded one. */
  resumed: boolean;
  /** The step's environment, with what the harness reads on top. */
  env: Record<string, string>;
  /** The run's next step, if any. */
  next: string | undefined;
  ctx: RunContext;
  /**
   * Checks the evidence, then settles the step by the answer: done, done and
   * stopping, or left open. Without one, a manual run's interactive step asks
   * at the terminal.
   */
  conclude(answer?: Answer): Outcome;
}

/** What differs between a manual run and a supervised one. The loop and its steps never ask which it is. */
export interface RunMode {
  /** Refuses a run this mode cannot carry out, before any step opens. */
  begin(ctx: RunContext): void;
  /** The command that carries a stopped run on, unless its problem names another. */
  recovery: string;
  /** Whether a step's open session is resumed, rather than a new one started. */
  resumes(step: Step): boolean;
  /** The request with what this mode tells a session on top of the step's own message. */
  request(request: SessionRequest, step: Step): SessionRequest;
  /** From the session's launch until the step is concluded or left open. */
  runSession(run: SessionRun): Promise<Outcome>;
  /**
   * After a step is done, before `next`: carry on in this process, hand the
   * rest of the run, through `until` when given, to another, or record and
   * return why it stops.
   */
  afterStep(ctx: RunContext, next: string, until: string | undefined): Promise<"continue" | "handed-off" | Problem>;
  /** The run stops at `step` with a problem, or with none named before a step began. */
  stopped(ctx: RunContext, step: string | undefined, problem: string): void;
}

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

export interface Answer {
  outcome: "done" | "done-stop" | "open";
  note?: string;
}

/** The step a note given after `name` would reach: the next session step. */
function noteTarget(name: string, ctx: RunContext): string | undefined {
  const { steps } = ctx.workflow;
  return steps.slice(steps.findIndex((s) => s.name === name) + 1).find(({ step }) => step.skill)?.name;
}

function runWorktreeStep(name: string, ctx: RunContext, dryRun: boolean): Outcome {
  console.log(`\n${bold(`▸ ${name}`)}  ${dim("code")}`);
  if (dryRun) return "done";
  const worktree = setupWorktree(currentRepo(ctx.record.checkout), ctx.config, ctx.task);
  for (const note of worktree.notes) console.log(`  ${note}`);
  ctx.record.recordTaskWorktree({ path: worktree.path, baseCommit: worktree.base }, ctx.settings);
  return "done";
}

function resumedSession(
  { name, step }: ResolvedStep,
  launch: Launch,
  ctx: RunContext,
  entry: EntryMode,
  mode: RunMode,
) {
  const previous = ctx.record.step(name);
  // Going back to a finished step means resuming its session: a new one would write a second document.
  const open = previous?.status === "open" || entry === "revisit";
  const resumes = mode.resumes(step) && open && entry !== "fresh" && previous?.session?.harness === launch.harness;
  return resumes ? previous.session?.id : undefined;
}

function sessionRequest(
  resolved: ResolvedStep,
  launch: Launch,
  cwd: string,
  ctx: RunContext,
  entry: EntryMode,
  mode: RunMode,
): SessionRequest {
  const { name, step } = resolved;
  const { record } = ctx;
  const note = record.note(name);
  const target = { step: name, task: ctx.task, folder: ctx.folder, mode: step.mode!, launch };
  const resume = resumedSession(resolved, launch, ctx, entry, mode);
  if (resume)
    return mode.request({ ...target, resume: { id: resume, ...(note && { message: noteLine(note) }) } }, step);
  const values = {
    task: ctx.task,
    link: join(LINK_DIR, ctx.task),
    folder: ctx.folder,
    task_worktree: record.taskWorktree?.path ?? "<task worktree>",
    base_commit: record.taskWorktree?.baseCommit ?? "<base commit>",
    skills: SKILLS_DIR,
  };
  const parts = openingParts(name, step, existsSync(cwd) ? cwd : record.checkout, ctx.config, values, note);
  return mode.request({ ...target, start: { skill: step.skill!, parts } }, step);
}

function printDryRun(cwd: string, session: PreparedSession) {
  console.log(dim(`  in ${cwd}`));
  const prefix = Object.entries(session.env)
    .map(([key, value]) => `${key}=${value} `)
    .join("");
  console.log(`  ${prefix}${shellQuote(session.argv)}`);
}

function concludeStep(
  name: string,
  step: Step,
  ctx: RunContext,
  cwd: string,
  next: string | undefined,
  given: Answer | undefined,
): Outcome {
  const problem = missingEvidence(name, step, ctx, cwd);
  if (problem) return { problem };
  const asks = step.mode === "interactive" && step.confirm !== false;
  const noteFor = next && noteTarget(name, ctx);
  const answer: Answer = given ?? (asks ? askFinished(name, next, noteFor || undefined, ctx) : { outcome: "done" });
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
    next: "keylight task worktree",
  };
}

/** A run typed at a terminal: each session in the foreground, and an interactive step confirmed there. */
const manualRun: RunMode = {
  begin() {},
  recovery: "keylight task run",
  resumes: (step) => step.mode === "interactive",
  request: (request) => request,
  async runSession({ name, step, launch, cwd, session, env, ctx, conclude }) {
    // Without a terminal a harness runs one turn and exits, leaving a skeleton of the step's document behind.
    if (step.mode === "interactive" && !(process.stdin.isTTY && process.stdout.isTTY))
      return { problem: "it is interactive, and there is no terminal for its session" };
    ctx.record.openStep(name, { harness: launch.harness, id: session.id });
    const result = await HARNESSES[launch.harness].run(session, { cwd, env, log: () => logFile(ctx, name) });
    if (result.id) ctx.record.recordSession(name, result.id);
    return result.problem ?? conclude();
  },
  afterStep: async () => "continue",
  stopped() {},
};

async function runStep(resolved: ResolvedStep, ctx: RunContext, run: StepRun, mode: RunMode): Promise<Outcome> {
  const { name, step, launch } = resolved;
  if (step.code === "worktree") return runWorktreeStep(name, ctx, run.dryRun);
  if (!launch) return { problem: resolved.problem ?? "it has no launch" };

  const missing = step.in === "worktree" && !run.dryRun ? worktreeProblem(ctx.record) : null;
  if (missing) return missing;
  const cwd = stepCwd(step, ctx.record);
  const request = sessionRequest(resolved, launch, cwd, ctx, run.entry, mode);
  const session = HARNESSES[launch.harness].prepare(request);

  console.log(`\n${bold(`▸ ${name}`)}  ${dim(session.label)}`);
  const note = ctx.record.note(name);
  if (note) console.log(dim(`  note: ${note}`));
  if (run.dryRun) {
    printDryRun(cwd, session);
    return "done";
  }
  const env = { ...stepEnv(ctx, name), ...session.env };
  const program = session.argv[0]!;
  if (!Bun.which(program, { PATH: env.PATH })) return { problem: `${program} is not on PATH` };
  return mode.runSession({
    name,
    step,
    launch,
    cwd,
    session,
    resumed: request.resume !== undefined,
    env,
    next: run.next,
    ctx,
    conclude: (answer) => concludeStep(name, step, ctx, cwd, run.next, answer),
  });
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
  return first && options.from ? "revisit" : "resume";
}

function stop(ctx: RunContext, mode: RunMode, step: string, outcome: Exclude<Outcome, "done">, next?: string): number {
  if (typeof outcome === "object") mode.stopped(ctx, step, outcome.problem);
  return reportStop(mode, step, outcome, next);
}

/** Says why the run stopped short, and returns the exit status. */
function reportStop(mode: RunMode, step: string, outcome: Exclude<Outcome, "done">, next: string | undefined): number {
  if (outcome === "open") {
    console.log(`${step} is left open.\n${nextLine(mode.recovery)}`);
    return 0;
  }
  if (outcome === "done-stop") {
    console.log(`Stopped before ${next}.\n${nextLine(mode.recovery)}`);
    return 0;
  }
  const why = /[.!?]$/.test(outcome.problem) ? outcome.problem : `${outcome.problem}.`;
  console.error(
    [
      `\nkeylight: ${step} is not finished: ${why}`,
      ...(outcome.details ?? []),
      nextLine(outcome.next ?? mode.recovery),
    ].join("\n"),
  );
  return 1;
}

/** The command that gives a task a profile the settings define, for one whose own has gone from them. */
function profileFix(settings: Settings): string {
  return nextLine(`keylight task run --profile ${settings.profile}`);
}

/** Refuses a run with a step in its range that cannot launch, before any step starts. */
function checkLaunches(ctx: RunContext, range: StepRange) {
  const { workflow } = ctx;
  if (workflow.unknownProfile) throw new TaskError(`${workflow.unknownProfile}\n${profileFix(ctx.settings)}`);
  const problem = workflow.steps.find(({ name, problem }) => problem && range.steps.includes(name))?.problem;
  if (problem) throw new ConfigError(problem);
}

/** Keeps --note for the first session step of the run. */
function takeNote(ctx: RunContext, range: StepRange, note: string) {
  const target = ctx.workflow.steps.find(({ name, step }) => range.steps.includes(name) && step.skill);
  if (!target) throw new TaskError("--note needs a step that starts a session, and this run has none");
  ctx.record.keepNote(target.name, note);
}

export async function runWorkflow(config: Config, settings: Settings, options: RunOptions): Promise<number> {
  const mode = options.supervised ? supervisedRun : manualRun;
  const ctx = runContext(config, settings, options);
  mode.begin(ctx);
  try {
    return await runRange(ctx, mode, options);
  } catch (err) {
    if (err instanceof TaskError || err instanceof ConfigError) mode.stopped(ctx, undefined, err.message);
    throw err;
  }
}

/** Before the range's step at `index`: the exit status when the run ends in this process, or null to carry on. */
async function handOn(ctx: RunContext, mode: RunMode, range: StepRange, index: number): Promise<number | null> {
  const next = range.steps[index]!;
  const after = await mode.afterStep(ctx, next, range.endsWorkflow ? undefined : range.last);
  if (after === "continue") return null;
  return after === "handed-off" ? 0 : reportStop(mode, next, after, range.steps[index + 1]);
}

async function runRange(ctx: RunContext, mode: RunMode, options: RunOptions): Promise<number> {
  const range = stepRange(ctx, options);
  if (!range) {
    console.log(`Every step of ${ctx.record.workflow} is done for ${ctx.task}.`);
    return 0;
  }
  checkLaunches(ctx, range);
  if (options.note) takeNote(ctx, range, options.note);
  console.log(`${bold(ctx.task)}  ${dim(`${ctx.record.workflow} workflow · ${ctx.record.profile} profile`)}`);
  for (const [index, name] of range.steps.entries()) {
    const resolved = reloadSettings(ctx, name);
    const next = range.steps[index + 1];
    const outcome = await runStep(
      resolved,
      ctx,
      { dryRun: options.dryRun ?? false, next, entry: entryMode(index === 0, options) },
      mode,
    );
    if (outcome !== "done") return stop(ctx, mode, name, outcome, next);
    const ended = next && !options.dryRun ? await handOn(ctx, mode, range, index + 1) : null;
    if (ended !== null) return ended;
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
  const recorded = record.step(name);
  if (recorded) {
    const state = recorded.status === "open" ? recorded.state : undefined;
    const said = state?.is === "problem" ? `problem: ${state.problem}` : state?.is === "delivered" ? "delivered" : "";
    return [documentNote(step, record.folder, settings), said && dim(said)].filter(Boolean).join("  ");
  }
  if (step.code) return dim("code");
  if (!launch) {
    if (problem) problems.add(problem);
    return "";
  }
  // Prepared, not run, so the line says exactly what the run will launch.
  const request = { step: name, task: "", folder: record.folder, mode: step.mode!, launch };
  return dim(HARNESSES[launch.harness].prepare({ ...request, start: { skill: step.skill!, parts: [] } }).label);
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
    console.log(`workflow  (not started)\n${nextLine("keylight task run [--workflow NAME]")}`);
    return 0;
  }
  console.log(`workflow  ${record.workflow}  (profile ${record.profile})`);
  const removed = record.taskWorktreeState() === "removed";
  if (record.taskWorktree) console.log(`worktree  ${record.taskWorktree.path}${removed ? "  (removed)" : ""}`);
  const workflow = record.resolved(settings);
  const problems = printSteps(record, workflow, settings);
  console.log(`folder    ${relative(process.cwd(), folder) || "."}`);
  if (record.stopped) console.log(`stopped   ${record.stopped}\n${nextLine("keylight step open")}`);
  if (removed && worktreeStillNeeded(record, workflow)) console.log(nextLine("keylight task worktree"));
  for (const problem of problems) console.log(problem);
  if (problems.length && workflow.unknownProfile) console.log(profileFix(settings));
  return 0;
}
