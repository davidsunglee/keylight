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
import { join } from "node:path";
import type { Config } from "./config";
import { ConfigError, TaskError } from "./errors";
import { type EvidenceContext, reviewContextVars, stepCwd, stepEnv, worktreeProblem } from "./evidence";
import {
  HARNESSES,
  type PreparedSession,
  type Problem,
  type SessionRequest,
  sessionLabel,
  sessionStartupProblem,
} from "./harness";
import { TaskRecord } from "./record";
import { currentPane } from "./rex";
import { ask, choose, nextLine, shellQuote } from "./say";
import {
  asksPerson,
  type LaunchSettings,
  loadSettings,
  type ResolvedStep,
  type ResolvedWorkflow,
  type ReviewPolicy,
  resolveWorkflow,
  type Settings,
  SKILLS_DIR,
  type Step,
} from "./settings";
import { type AnswerOutcome, type RecordedSession, type TaskSteps, taskSteps } from "./step-progress";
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
  /** A task a dry run of `task start` would create, with the record it would write. */
  unwrittenTask?: { task: string; record: TaskRecord };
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

/** The notes waiting for a step, as one part of its session's message, or undefined when there are none. */
function notesMessage(notes: string[]): string | undefined {
  if (notes.length <= 1) return notes[0] && `A note from the user for this step: ${notes[0]}`;
  return ["Notes from the user for this step, in the order given:", ...notes.map((note) => `- ${note}`)].join("\n");
}

/**
 * What an implementation step's evidence needs of its reviews, told in its
 * opening message because the step may be named anything and its base
 * commit is in the task record alone.
 */
function reviewsPart(policy: ReviewPolicy, baseCommit: string): string {
  const started = "every review this session starts must end clean too";
  return policy === "direct"
    ? `Keylight finishes this step once the implementation has a clean review under boundary implementation, from the task worktree's base commit ${baseCommit}; ${started}.`
    : `Keylight finishes this step once every phase of the outline is marked ✅ and each phase whose Review says Yes has a clean review under boundary phase-N; ${started}.`;
}

/** A new session's opening message after the skill to run. */
function openingParts(
  { name, step, reviewPolicy }: ResolvedStep,
  cwd: string,
  config: Config,
  values: Record<string, string>,
  noted: string | undefined,
): string[] {
  const parts: string[] = [];
  if (step.prompt) parts.push(fill(step.prompt.trim(), values));
  if (reviewPolicy) parts.push(reviewsPart(reviewPolicy, values.base_commit!));
  const added = promptFile(name, cwd, config);
  if (added) parts.push(added);
  if (noted) parts.push(noted);
  if (step.mode === "headless") parts.push(UNATTENDED);
  return parts;
}

export interface RunContext extends EvidenceContext {
  repo: Repo;
  config: Config;
  /** The record's workflow resolved by `settings`, again whenever the settings are reloaded. */
  workflow: ResolvedWorkflow;
  steps: TaskSteps;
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
  launch: LaunchSettings;
  cwd: string;
  session(): PreparedSession;
  resumeId?: string;
  fresh: boolean;
  /** The notes `session` carries, which the step's first launch takes, whether of `session` or a resumption. */
  notes: string[];
  /** The step's environment before the prepared harness adds its own. */
  env: Record<string, string>;
  /** Whether the step implements, so that its live session starts the reviews its evidence then requires. */
  startsReviews: boolean;
  /** The run's next step, if any. */
  next: string | undefined;
  ctx: RunContext;
  /** A tell must claim the composed message before launch and submit exactly the recorded words. */
  resume(
    id: string,
    message: string,
    notes: string[],
  ): { message: string; prepare(recorded?: string): PreparedSession };
}

/** What differs between a manual run and a supervised one. The loop and its steps never ask which it is. */
export interface RunMode {
  sessionOptions: Pick<SessionRequest, "supervised">;
  /** Refuses a run this mode cannot carry out, before any step opens. */
  begin?(ctx: RunContext): () => void;
  /** The command that carries a stopped run on, unless its problem names another. */
  recovery: string;
  /** Whether a step's open session is resumed, rather than a new one started. */
  resumes(step: Step): boolean;
  /** The step as this mode runs it, given the session it is recorded in. */
  openedStep(configured: Step, session: RecordedSession | undefined): Step;
  /** The request with what this mode tells a session on top of the step's own message. */
  request(request: SessionRequest, step: Step): SessionRequest;
  /** From the session's launch until the step is concluded or left open. */
  runSession(run: SessionRun): Promise<Outcome>;
  /** Without a hand-off the loop continues in this process. */
  afterStep?(ctx: RunContext, ended: string, next: string, until: string): "handed-off" | Problem;
  /** The run stops at `step` with a problem, or with none named before a step began. */
  stopped?(ctx: RunContext, step: string | undefined, problem: string): void;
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
  outcome: AnswerOutcome;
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
  launch: LaunchSettings,
  ctx: RunContext,
  entry: EntryMode,
  mode: RunMode,
) {
  const progress = ctx.steps.step(name);
  const session = progress.session();
  // Going back to a finished step means resuming its session: a new one would write a second document.
  const open = progress.status().is === "open" || entry === "revisit";
  const resumes = mode.resumes(step) && open && entry !== "fresh" && session?.harness === launch.harness;
  return resumes ? session.id : undefined;
}

function sessionRequest(
  resolved: ResolvedStep,
  target: Omit<SessionRequest, "start" | "resume">,
  cwd: string,
  ctx: RunContext,
  resume: string | undefined,
  mode: RunMode,
  notes: string[],
): SessionRequest {
  const { step } = resolved;
  const { record } = ctx;
  const noted = notesMessage(notes);
  if (resume) return mode.request({ ...target, resume: { id: resume, ...(noted && { message: noted }) } }, step);
  const values = {
    task: ctx.task,
    link: join(LINK_DIR, ctx.task),
    folder: ctx.folder,
    task_worktree: record.taskWorktree?.path ?? "<task worktree>",
    base_commit: record.taskWorktree?.baseCommit ?? "<base commit>",
    skills: SKILLS_DIR,
  };
  const parts = openingParts(resolved, existsSync(cwd) ? cwd : record.checkout, ctx.config, values, noted);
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
  next: string | undefined,
  occurrence: string | undefined,
): Outcome {
  const progress = ctx.steps.step(name);
  const checked = progress.checkEvidence(occurrence);
  if ("problem" in checked) return { problem: checked.problem };
  const noteFor = next && noteTarget(name, ctx);
  const answer: Answer = asksPerson(step) ? askFinished(name, next, noteFor || undefined, ctx) : { outcome: "done" };
  // Left as started, so the next run resumes this session instead of moving on.
  if (answer.outcome === "open") return "open";
  if (!progress.finish(checked.token)) return { problem: "it changed while it was being confirmed" };
  if (answer.note && noteFor) ctx.record.keepNote(noteFor, answer.note);
  // Stopping after the run's last step is where the run ends anyway.
  return answer.outcome === "done-stop" && !next ? "done" : answer.outcome;
}

/** A run typed at a terminal: each session in the foreground, and an interactive step confirmed there. */
const manualRun: RunMode = {
  sessionOptions: {},
  recovery: "keylight task run",
  resumes: (step) => step.mode === "interactive",
  openedStep: (configured) => configured,
  request: (request) => request,
  async runSession({ name, step, launch, cwd, session: prepare, notes, env, startsReviews, ctx, next }) {
    // Without a terminal a harness runs one turn and exits, leaving a skeleton of the step's document behind.
    if (step.mode === "interactive" && !(process.stdin.isTTY && process.stdout.isTTY))
      return { problem: "it is interactive, and there is no terminal for its session" };
    const session = prepare();
    const io = { cwd, env: { ...env, ...session.env } };
    const startupProblem = sessionStartupProblem(session, io);
    if (startupProblem) return { problem: startupProblem };
    const progress = ctx.steps.step(name);
    const occurrence = progress.open({ harness: launch.harness, id: session.id }, { taken: notes });
    const pane = currentPane();
    const reviewing = startsReviews && occurrence ? reviewContextVars({ occurrence, ...(pane && { pane }) }) : {};
    const live = { ...io, env: { ...io.env, ...reviewing }, log: () => logFile(ctx, name) };
    const result = await HARNESSES[launch.harness].run(session, live);
    if (result.id) progress.recordSession(result.id, occurrence);
    return result.problem ?? concludeStep(name, step, ctx, next, occurrence);
  },
};

async function runStep(configured: ResolvedStep, ctx: RunContext, run: StepRun, mode: RunMode): Promise<Outcome> {
  const { name, launch } = configured;
  if (configured.step.code === "worktree") return runWorktreeStep(name, ctx, run.dryRun);
  if (!launch) return { problem: configured.problem ?? "it has no launch" };
  const reviewerProblem = nativeReviewerProblem(ctx, configured);
  if (reviewerProblem) return { problem: reviewerProblem };

  // For the notes kept since the record was last read, such as from the supervisor.
  ctx.record.reload();
  const step = mode.openedStep(configured.step, run.entry === "fresh" ? undefined : ctx.steps.step(name).session());
  const resolved = { ...configured, step };
  const missing = step.in === "worktree" && !run.dryRun ? worktreeProblem(ctx.record) : null;
  if (missing) return missing;
  const cwd = stepCwd(step, ctx.record);
  const notes = ctx.record.notes(name);
  const resumeId = resumedSession(resolved, launch, ctx, run.entry, mode);
  const target = { step: name, task: ctx.task, folder: ctx.folder, mode: step.mode, launch, ...mode.sessionOptions };
  const session = () =>
    HARNESSES[launch.harness].prepare(sessionRequest(resolved, target, cwd, ctx, resumeId, mode, notes));
  const label = sessionLabel({ ...target, resume: resumeId ? { id: resumeId } : undefined });

  console.log(`\n${bold(`▸ ${name}`)}  ${dim(label)}`);
  for (const note of notes) console.log(dim(`  note: ${note}`));
  if (run.dryRun) {
    const prepared = session();
    if (prepared.launchProblem) return { problem: prepared.launchProblem };
    printDryRun(cwd, prepared);
    return "done";
  }
  const env = {
    ...stepEnv(ctx, name),
    KEYLIGHT_CONFIG: ctx.config.configDir,
    KEYLIGHT_STEP_CHECKOUT: ctx.repo.checkout,
  };
  return mode.runSession({
    name,
    step,
    launch,
    cwd,
    session,
    resumeId,
    fresh: run.entry === "fresh",
    notes,
    env,
    startsReviews: configured.reviewPolicy !== undefined,
    next: run.next,
    ctx,
    resume(id, instruction, notes) {
      const first = [instruction, notesMessage(notes)].filter(Boolean).join("\n\n");
      const message = mode.request({ ...target, resume: { id, message: first } }, step).resume?.message ?? "";
      return {
        message,
        prepare: (recorded = message) =>
          HARNESSES[launch.harness].prepare({ ...target, resume: { id, message: recorded } }),
      };
    },
  });
}

function runContext(config: Config, settings: Settings, options: RunOptions): RunContext {
  const repo = currentRepo();
  const { unwrittenTask } = options;
  const task = unwrittenTask?.task ?? currentTask(repo, options.named);
  const folder = taskFolder(repo, config, task);
  const record =
    unwrittenTask?.record ??
    TaskRecord.openOrCreate(
      folder,
      { checkout: repo.checkout, workflow: options.workflow, profile: options.profile },
      settings,
      { dryRun: options.dryRun },
    );
  const workflow = record.resolved(settings);
  const steps = taskSteps(record, { task, settings, workflow });
  return { repo, task, folder, config, settings, workflow, record, steps };
}

interface StepRange {
  steps: string[];
  last: string;
}

/**
 * The steps from --from or where the run resumes, through --until. A
 * supervised run leaves out the steps already done after its first, since a
 * task continued on another workflow can have done steps after its first
 * unfinished one; a manual run goes back through them, as a run that went back
 * to a step with --from would. Null when every step is done and no --from is
 * given.
 */
function stepRange(ctx: RunContext, options: RunOptions): StepRange | null {
  const steps = ctx.workflow.steps.map(({ name }) => name);
  for (const flagged of [options.from, options.until]) {
    if (flagged && !steps.includes(flagged))
      throw new TaskError(`"${flagged}" is not a step of the ${ctx.record.workflow} workflow (${steps.join(", ")})`);
  }
  const end = options.until ? steps.indexOf(options.until) : steps.length - 1;
  const unfinished = ctx.record.nextStep(ctx.workflow);
  const toOpen = options.supervised ? ctx.record.supervisedStep(ctx.workflow) : unfinished;
  const next = toOpen && steps.indexOf(toOpen.name) <= end ? toOpen : unfinished;
  const first = options.from ?? next?.name;
  if (first === undefined) return null;
  const start = steps.indexOf(first);
  if (options.from && start > end) throw new TaskError(`"${first}" comes after "${options.until}" in the workflow.`);
  const selected = steps
    .slice(start, end + 1)
    .filter((name) => name === first || !options.supervised || !ctx.record.isDone(name));
  return { steps: selected, last: steps[end]! };
}

/**
 * A run can last hours: read the settings again, so an edit to a profile or step applies from the next step on.
 * Returns the step as the settings in use resolve it.
 */
function reloadSettings(ctx: RunContext, name: string): ResolvedStep {
  try {
    const latest = loadSettings(ctx.config.configDir, ctx.repo.checkout);
    if (latest.workflows[ctx.record.workflow]?.steps.includes(name)) {
      ctx.settings = latest;
      ctx.workflow = resolveWorkflow(latest, ctx.record.workflow, ctx.record.profile);
      ctx.steps = taskSteps(ctx.record, ctx);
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
  if (typeof outcome === "object") mode.stopped?.(ctx, step, outcome.problem);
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
const profileFix = (settings: Settings) => `keylight task run --profile ${settings.defaults.profile}`;

/**
 * Why a step that starts reviews cannot run them in Rex: a reviewer there
 * opens in a pane of its own, so the profile names its harness rather than
 * leaving it to the standalone default.
 */
function nativeReviewerProblem(ctx: RunContext, { name, reviewPolicy, reviewer }: ResolvedStep): string | undefined {
  if (reviewPolicy && !reviewer && currentPane())
    return `profile "${ctx.record.profile}", step "${name}": name a reviewer harness, which runs in a Rex pane of its own`;
}

/** Refuses a run with a step in its range that cannot launch, before any step starts. */
function checkLaunches(ctx: RunContext, range: StepRange) {
  const { workflow } = ctx;
  if (workflow.unknownProfile) throw new TaskError(`${workflow.unknownProfile}\n${nextLine(profileFix(ctx.settings))}`);
  const inRange = workflow.steps.filter(({ name }) => range.steps.includes(name));
  const problem = inRange.map((step) => step.problem ?? nativeReviewerProblem(ctx, step)).find(Boolean);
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
  const end = mode.begin?.(ctx);
  try {
    return await runRange(ctx, mode, options);
  } catch (err) {
    if (err instanceof TaskError || err instanceof ConfigError) mode.stopped?.(ctx, undefined, err.message);
    throw err;
  } finally {
    end?.();
  }
}

/** Before the range's step at `index`: the exit status when the run ends in this process, or null to carry on. */
function handOn(ctx: RunContext, mode: RunMode, range: StepRange, index: number): number | null {
  const next = range.steps[index]!;
  const after = mode.afterStep?.(ctx, range.steps[index - 1]!, next, range.last);
  if (after === undefined) return null;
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
    const ended = next && !options.dryRun ? handOn(ctx, mode, range, index + 1) : null;
    if (ended !== null) return ended;
  }
  if (!options.dryRun) {
    const complete = ctx.record.nextStep(ctx.workflow) === undefined;
    console.log(
      `\n${complete ? `${ctx.task}: the ${ctx.workflow.workflow} workflow is complete.` : `Stopped after ${range.last}.`}`,
    );
  }
  return 0;
}
