// A supervised run: `keylight task run --supervised` in a Rex pane. Every
// session step is an ordinary session there, started with keylight's hooks.
// The session delivers its step with `keylight step deliver`; the runner reads
// that and the hooks from the step's event log, concludes the step, opens the
// next step's pane below its own and exits, so its pane closes. The last step
// has no hand-off: its session stays open until the person quits it, or until
// the task continues on another workflow from a pane opened below it.
//
// The task record's runner is the pane whose runner drives the task. Taking
// it is how `keylight step open`, a hand-off and a runner starting up keep a
// second runner from starting while one is live or about to be; a runner
// gives it up as it exits, unless it handed the task on. Its supervisor is
// the pane of the session the person talks to about the task: `keylight step
// open` makes the pane it runs in the supervisor, and the person's answers
// reach the runner through the record.

import { join } from "node:path";
import type { Config } from "./config";
import { TaskError } from "./errors";
import {
  appendEvent,
  eventReader,
  recordHook,
  replayHook,
  type StepEvent,
  tellAttemptReader,
  tellObservationMonitor,
} from "./events";
import { missingEvidence, stepCwd } from "./evidence";
import {
  currentSession,
  HARNESS_HOME_VARS,
  HARNESSES,
  type PreparedSession,
  type StartedSession,
  sessionStartupProblem,
  startSession,
  stepHarness,
} from "./harness";
import {
  type AnswerOutcome,
  documentedSteps,
  openedStep,
  type Retained,
  type Runner,
  type StepRecord,
  type StepState,
  sameAnswer,
  TaskRecord,
} from "./record";
import { currentPane, isPaneAlive, type ProgramStatus, reportStatus, splitPane } from "./rex";
import type { Outcome, RunContext, RunMode, SessionRun } from "./run";
import { nextLine, shellQuote, stepAnswerCommand, stepOpenCommand, stepReleaseCommand } from "./say";
import { asksPerson, type ResolvedStep, type ResolvedWorkflow, resolveWorkflow, type Settings } from "./settings";
import { currentRepo, currentTask, taskFolder } from "./task";
import { type Derived, deriveStepState, PASS_INTERVAL_MS, scaled, type Tracked, trackStep } from "./track";

const ENTRY = join(import.meta.dir, "keylight.ts");

const DELIVER =
  "When the skill's work is finished, run `keylight step deliver` as your last act. If it refuses, put right what it reports and run it again.";
const CONFIRM =
  "Once it is delivered, end your final reply by telling the person that the supervisor is waiting for them to confirm the step there.";
const CARRY_ON = "keylight restarted the runner this session reports to. Carry on with the step from where it stopped.";
const SENT_BACK = "The person says the step is not complete yet. Ask them what is missing.";

/** How long a claim on the runner waits for the pane it opened to take it, before it counts as abandoned. */
const CLAIM_ABANDONED_MS = 30_000;

/**
 * Whether a pane the record names is live, Rex asked about `seen` before the
 * record's lock is taken: a Rex call can outlast the age at which a lock
 * counts as abandoned. A pane recorded after `seen` was read has just taken
 * its place, so is live.
 */
function paneLiveness(seen: string | undefined): (pane: string) => boolean {
  const seenAlive = seen !== undefined && isPaneAlive(seen);
  return (pane) => pane !== seen || seenAlive;
}

/**
 * Why the task's runner is taken for `own` (a runner's pane, or undefined for
 * one about to be opened). A runner that only keeps a done step's session
 * open does not hold it.
 */
export function runnerTaken(own: string | undefined, alive: (pane: string) => boolean) {
  return (runner: Runner | undefined, retained: Retained | undefined): string | null => {
    if (!runner) return null;
    if (runner.pane)
      return runner.pane !== own && runner.pane !== retained?.pane && alive(runner.pane)
        ? `its runner is live in pane ${runner.pane}`
        : null;
    const fresh = Date.now() - Date.parse(runner.since) < scaled(CLAIM_ABANDONED_MS);
    return fresh && !own ? "a pane is being opened for its next step" : null;
  };
}

/** The rest of a run handed to the next pane: from its next step through the run's last. */
interface HandedRange {
  from: string;
  until: string;
}

/**
 * The variables that give a program in a new pane the CLI and harness
 * configuration of this process, as `env` arguments: a Rex pane starts from
 * the login environment.
 */
export function paneEnv(config: Config): string[] {
  const homes = HARNESS_HOME_VARS.filter((name) => process.env[name]).map((name) => `${name}=${process.env[name]}`);
  return [
    `PATH=${process.env.PATH ?? ""}`,
    `KEYLIGHT_ROOT=${config.root}`,
    `KEYLIGHT_PORT=${config.port}`,
    `KEYLIGHT_CONFIG=${config.configDir}`,
    `KEYLIGHT_PUBLIC_URL=${config.publicUrl ?? ""}`,
    ...homes,
  ];
}

/** The runner for the next step, in the checkout and with the configuration of this one. */
function runnerCommand(task: string, config: Config, range: HandedRange | undefined): string[] {
  return [
    "env",
    ...paneEnv(config),
    ...(process.env.REX_SERVER ? [`REX_SERVER=${process.env.REX_SERVER}`] : []),
    process.execPath,
    ENTRY,
    "task",
    "run",
    "--task",
    task,
    "--supervised",
    ...(range ? ["--from", range.from, "--until", range.until] : []),
  ];
}

interface PaneTarget {
  task: string;
  config: Config;
  record: TaskRecord;
}

interface PanePlace {
  side: "right" | "below";
  focus: boolean;
  /** The pane to split; without one, this process's own. */
  anchor?: string;
  range?: HandedRange;
}

/** Splits a pane running the runner for `step`, and gives `claim` that pane. */
function openStepPane(
  { task, config, record }: PaneTarget,
  claim: Runner,
  step: string,
  { side, focus, anchor = currentPane()!, range }: PanePlace,
) {
  const pane = splitPane(anchor, {
    side,
    cwd: record.checkout,
    label: `${task} · ${step}`,
    focus,
    command: runnerCommand(task, config, range),
  });
  record.settleClaim(claim, pane);
}

/**
 * Makes `pane` the task's supervisor. Refused while another live pane
 * supervises it, unless the person takes the task over.
 */
function supervise(record: TaskRecord, task: string, pane: string, takeOver: boolean) {
  const seen = record.supervisor?.pane;
  const alive = paneLiveness(seen === pane ? undefined : seen);
  record.recordSupervisor(
    pane,
    (supervisor) =>
      supervisor && supervisor.pane !== pane && !takeOver && alive(supervisor.pane)
        ? `${task} is supervised from pane ${supervisor.pane}.\n${nextLine("keylight step open --take-over")}`
        : null,
    currentSession(process.env)?.key,
  );
}

/**
 * Claims the runner's place for a pane about to be opened, or returns
 * undefined while a live runner drives the task, which this pane then only
 * supervises. A move to another workflow is refused then.
 */
function claimRunner(record: TaskRecord, task: string, workflow: string): Runner | undefined {
  const taken = runnerTaken(undefined, paneLiveness(record.runner?.pane));
  try {
    return record.takeRunner(undefined, taken);
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    const running = `${task} is already running: ${err.message}`;
    if (workflow !== record.workflow)
      throw new TaskError(`${running}, so it stays on the ${record.workflow} workflow. This pane supervises it.`);
    console.log(`${running}. This pane supervises it.`);
    return undefined;
  }
}

/**
 * Opens the pane for `next` to the right of the supervisor's, or below the
 * pane of a retained session while it is live, which closes once the new
 * step's runner opens it.
 */
function openFromSupervisor(target: PaneTarget, claim: Runner, next: ResolvedStep, supervisor: string) {
  const { record } = target;
  let retained: Retained | undefined;
  try {
    retained = record.retained && isPaneAlive(record.retained.pane) ? record.retained : undefined;
    openStepPane(target, claim, next.name, {
      side: retained ? "below" : "right",
      anchor: retained?.pane ?? supervisor,
      focus: next.step.mode === "interactive",
    });
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    record.recordStop(`${next.name} could not start: no pane could be opened: ${err.message}`);
    throw new TaskError(`no pane could be opened for ${next.name}: ${err.message}\n${nextLine("keylight step open")}`);
  }
  console.log(
    retained
      ? `Opened ${next.name} below ${retained.step}, whose session closes once ${next.name} starts.`
      : `Opened ${next.name} in a pane on the right.`,
  );
}

export interface OpenRequest {
  /** Supervise the task even while another live pane supervises it. */
  takeOver?: boolean;
  /** Continue the task on this workflow, its done steps kept. */
  workflow?: string;
}

/**
 * `keylight step open`: makes this pane the task's supervisor and opens the
 * pane for the step to resume or start, or attaches to the runner already
 * driving the task.
 */
export function openFirstStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  { takeOver = false, workflow }: OpenRequest = {},
): number {
  const pane = currentPane();
  if (!pane) {
    throw new TaskError(`keylight step open opens a pane beside this one, and this is not a Rex pane.
${nextLine("keylight task run")}`);
  }
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record =
    TaskRecord.open(folder) ?? TaskRecord.openOrCreate(folder, { checkout: repo.checkout, workflow }, settings);
  const target = resolveWorkflow(settings, workflow ?? record.workflow, record.profile);
  supervise(record, task, pane, takeOver);
  const finished = () => {
    console.log(`Every step of ${target.workflow} is done for ${task}.`);
    return 0;
  };
  if (!record.supervisedStep(target)) return finished();
  const claim = claimRunner(record, task, target.workflow);
  if (!claim) return 0;
  // The claim read the record afresh: a step can finish while Rex is asked whether its runner's pane is live.
  const next = record.supervisedStep(target);
  if (!next) {
    record.dropClaim(claim);
    return finished();
  }
  if (target.workflow !== record.workflow) {
    record.retarget({ workflow: target.workflow }, settings);
    console.log(`${task} continues on the ${target.workflow} workflow, its done steps kept.`);
  }
  openFromSupervisor({ task, config, record }, claim, next, pane);
  return 0;
}

/** `keylight step deliver`, run by a supervised session as its last act. Refused while the evidence is missing. */
export function deliverStep(settings: Settings, env: Record<string, string | undefined>): number {
  const {
    KEYLIGHT_TASK: task,
    KEYLIGHT_TASK_FOLDER: folder,
    KEYLIGHT_STEP: name,
    KEYLIGHT_STEP_OCCURRENCE: occurrence,
  } = env;
  const harness = stepHarness(env);
  const record = folder ? TaskRecord.open(folder) : null;
  if (!task || !folder || !name || !harness || !record) {
    throw new TaskError("keylight step deliver is run by a supervised step's session, as its last act.");
  }
  const configured = record.resolved(settings).steps.find((s) => s.name === name)?.step;
  if (!configured) throw new TaskError(`"${name}" is not a step of the ${record.workflow} workflow.`);
  const opening = record.step(name);
  const step = openedStep(configured, opening?.occurrence === occurrence ? opening : undefined);
  const problem = missingEvidence(name, step, { task, folder, settings, record }, stepCwd(step, record));
  if (problem) throw new TaskError(`${name} is not finished: ${problem}. Put that right, then deliver it again.`);
  appendEvent(folder, name, {
    event: "delivery",
    session: harness.sessionId(env),
    occurrence,
    launch: env.KEYLIGHT_STEP_LAUNCH,
  });
  const then = asksPerson(step)
    ? "Once this turn ends, it waits for the person to confirm it in the supervisor."
    : step.mode === "interactive"
      ? "keylight concludes it once this turn ends."
      : `keylight concludes it once this turn ends and any hold is cleared with ${stepReleaseCommand(task, name)}.`;
  const pending = opening?.pendingTells || opening?.freshAnswer;
  console.log(
    `${name} is delivered. ${pending ? "It stays open for outstanding tells and any fresh completion answer." : then}`,
  );
  return 0;
}

const isAnswer = (word: string): word is AnswerOutcome => ["done", "done-stop", "open"].includes(word);

interface OpenStep {
  task: string;
  folder: string;
  record: TaskRecord;
  workflow: ResolvedWorkflow;
  step: ResolvedStep;
}

/** The task's open step, for what the person says about it; refused when it has none. */
function findOpenStep(config: Config, settings: Settings, named: string | undefined, target?: string): OpenStep {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record = TaskRecord.open(folder);
  const workflow = record?.resolved(settings);
  const step =
    target === undefined
      ? workflow && record?.supervisedStep(workflow)
      : workflow?.steps.find((s) => s.name === target);
  if (!record || !workflow || !step || record.step(step.name)?.status !== "open")
    throw new TaskError(`${task} has no open step${target ? ` named ${target}` : " to answer"}.`);
  return { task, folder, record, workflow, step };
}

/**
 * Says what was recorded about the open step, and who acts on it: the runner
 * driving it in a live pane, or the one `keylight step open` starts.
 */
function acknowledge({ task, record, workflow, step }: OpenStep, recorded: string, then: string) {
  const running = record.runningStep(workflow);
  if (running?.name === step.name && isPaneAlive(running.pane))
    console.log(`${recorded}. Its runner in pane ${running.pane} ${then}.`);
  else if (record.supervisedStep(workflow)?.name === step.name)
    console.log(`${recorded}, whose pane has closed.\n${nextLine(stepOpenCommand(task))}`);
  else console.log(`${recorded}, whose runner will act on it when it resumes.`);
}

/**
 * `keylight step answer`: records the person's answer for the task's open
 * step. A tell can require the person to answer again after its turn.
 */
export function answerStep(config: Config, settings: Settings, named: string | undefined, word: string): number {
  if (!isAnswer(word)) {
    throw new TaskError(`the answer is done, done-stop or open.\n${nextLine("keylight step answer --help")}`);
  }
  const open = findOpenStep(config, settings, named);
  const { task, folder, record, step } = open;
  const events = eventReader(folder, step.name);
  const deferred = record.recordAnswer(step.name, word, events, () =>
    missingEvidence(step.name, step.step, { task, folder, settings, record }, stepCwd(step.step, record)),
  );
  if (deferred) {
    console.log(`Kept ${step.name} open. A tell requires a fresh completion answer after its turn.`);
    return 0;
  }
  acknowledge(open, `Answered ${word} for ${step.name}`, "acts on it");
  return 0;
}

function changedTellTarget(
  event: StepEvent,
  target: { occurrence: string; launch: string; session: string },
  claiming: boolean,
) {
  if (event.occurrence !== target.occurrence) return false;
  if (event.event === "launch") return true;
  if (event.launch !== target.launch) return false;
  switch (event.event) {
    case "exit":
    case "delivery":
    case "permission":
    case "permission-prompt":
      return true;
    case "prompt":
      return claiming || event.session !== target.session;
    default:
      return false;
  }
}

async function sampleTell(record: TaskRecord, name: string, tracked: Tracked) {
  const runner = record.runner;
  const opening = tracked.recorded;
  const pane = runner?.pane;
  if (!pane || runner.step !== name || !opening?.session) return { problem: `${name} has no live supervised runner.` };
  const harness = HARNESSES[opening.session.harness];
  const occurrence = opening.occurrence;
  const session = opening.session.id;
  const foreground = tracked.foreground;
  const sampled = foreground?.pane === pane && tracked.session === session ? foreground : undefined;
  const launch = sampled?.launch;
  const target =
    occurrence && session && launch
      ? { step: name, occurrence, pane, since: runner.since, launch, session, directory: sampled?.directory }
      : undefined;
  let readiness: Awaited<ReturnType<typeof harness.readTellReadiness>>;
  try {
    if (!isPaneAlive(pane)) return { problem: `${name} has no live supervised runner.` };
    readiness = await harness.readTellReadiness(pane, sampled?.activityAt, target);
  } catch (error) {
    if (error instanceof TaskError) return { problem: error.message };
    throw error;
  }
  if (readiness === "permission" || readiness === "question")
    return { problem: `${name} has a ${readiness} dialog open in pane ${pane}.` };
  if (!target) return { problem: `${name}'s opening prompt has not reached a known live session.` };
  if (readiness === "unavailable")
    return { problem: `${name}’s Claude tell mod is unavailable or has stopped responding in pane ${pane}.` };
  if (readiness === "unknown") return { problem: `${name}'s foreground session is ${readiness} in pane ${pane}.` };
  return {
    canSubmit: readiness === "idle",
    target,
    harness,
    readyEvents: (latest: StepEvent[], forClaim = false) => {
      if (latest === tracked.events) return latest;
      if (latest.length <= tracked.events.length) return;
      if (latest.slice(tracked.events.length).some((e) => changedTellTarget(e, target, forClaim))) return;
      return latest;
    },
  };
}

export async function tellStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  name: string,
  instruction: string | { action: "resend" | "dismiss"; ref: string },
) {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record = TaskRecord.open(folder);
  if (typeof instruction !== "string") {
    if (!record) throw new TaskError(`No tell attempt ${instruction.ref} was recorded for ${name}.`);
    console.log(record.resolveTellAttempt(name, instruction.ref, instruction.action, tellAttemptReader(folder, name)));
    return 0;
  }
  return acceptLiveTell(record, settings, folder, task, name, instruction);
}

async function acceptLiveTell(
  record: TaskRecord | null,
  settings: Settings,
  folder: string,
  task: string,
  name: string,
  words: string,
) {
  if (!words.trim()) throw new TaskError("a tell needs some text.");
  const workflow = record?.resolved(settings) ?? resolveWorkflow(settings, settings.default, settings.profile);
  const resolved = workflow.steps.find((candidate) => candidate.name === name);
  if (!resolved) throw new TaskError(`"${name}" is not a step of the ${workflow.workflow} workflow.`);
  if (!resolved.step.skill) throw new TaskError(`${name} is a code step and opens no session.`);
  if (record ? record.isDone(name) : documentedSteps(folder, workflow, settings).includes(name)) {
    if (!record?.step(name)?.session?.id) throw new TaskError(`${name} is done and has no recorded session to reopen.`);
    const command = shellQuote([
      "keylight",
      "step",
      "reopen",
      "--task",
      task,
      ...(name.startsWith("-") ? ["--"] : []),
      name,
    ]);
    throw new TaskError(`${name} is done.\n${nextLine(command)}`);
  }
  const opening = record?.step(name);
  if (!record || opening?.status !== "open") {
    const command = shellQuote(["keylight", "step", "note", "--task", task, `--step=${name}`, "TEXT"]);
    throw new TaskError(`${name} has not opened.\n${nextLine(command)}`);
  }
  const events = eventReader(folder, name);
  const observed = events();
  const sample = await sampleTell(record, name, {
    ...deriveStepState(observed, openedStep(resolved.step, opening), opening),
    events: observed,
    recorded: opening,
  });
  if (!sample.target) throw new TaskError(sample.problem);
  const id = record.acceptTell(sample.target, words, (current) => {
    const latest = sample.readyEvents(events());
    if (!latest) return false;
    if (deriveStepState(latest, openedStep(resolved.step, current), current).awaitingConfirmation)
      throw new TaskError(`${name} has a delivery awaiting confirmation.`);
    return true;
  });
  console.log(`Accepted tell ${id} for ${name}.`);
  return 0;
}

export function setStepHold(
  config: Config,
  settings: Settings,
  named: string | undefined,
  target: string,
  hold: boolean,
): number {
  const open = findOpenStep(config, settings, named, target);
  const { task, record, step, folder } = open;
  const opening = record.step(target);
  const active = openedStep(step.step, opening);
  if (active.mode !== "headless") {
    const refusal = `${target} is interactive. Holds apply to autonomous steps.`;
    const canAnswer = asksPerson(active) && record.supervisedStep(open.workflow)?.name === target;
    throw new TaskError(canAnswer ? `${refusal}\n${nextLine(stepAnswerCommand(task))}` : refusal);
  }
  const occurrence = opening?.occurrence;
  const runner = hold ? record.runner : undefined;
  if (hold && (!runner?.pane || runner.step !== target || !isPaneAlive(runner.pane)))
    throw new TaskError(`${target} has no live supervised runner.`);
  const events = eventReader(folder, target);
  const changed = record.setHold(
    target,
    occurrence,
    settings,
    runner,
    (progress, step) => deriveStepState(events(), step, progress).state,
  );
  if (hold)
    console.log(
      changed ? `Held ${target}. Release it with ${stepReleaseCommand(task, target)}.` : `${target} is already held.`,
    );
  else if (changed)
    acknowledge(open, `Released ${target}`, "checks the delivery, outstanding tells and any fresh completion answer");
  else console.log(`${target} is already released.`);
  return 0;
}

/**
 * The session step a note reaches when none is named: the first not done
 * whose session has not opened.
 */
function nextSessionStep(record: TaskRecord, workflow: ResolvedWorkflow): string | undefined {
  const waiting = ({ name, step }: ResolvedStep) =>
    step.skill && !record.isDone(name) && record.step(name)?.status !== "open";
  return workflow.steps.find(waiting)?.name;
}

/** Why `name` is no session step of the workflow to keep a note for, or null when it is one. */
function noteRefusal(workflow: ResolvedWorkflow, name: string): string | null {
  const resolved = workflow.steps.find((step) => step.name === name);
  if (!resolved) {
    const steps = workflow.steps.map((step) => step.name).join(", ");
    return `"${name}" is not a step of the ${workflow.workflow} workflow (${steps}).`;
  }
  return resolved.step.skill ? null : `${name} is a code step, and opens no session to take a note.`;
}

/** Why step `name`, as recorded, takes no note, or null when a session of it is still to open in the run. */
function noteBlocked(name: string, recorded: StepRecord | undefined): string | null {
  if (recorded?.status === "done")
    return `${name} is done, and no session of it opens again in the run.\n${nextLine(`keylight step reopen ${name} --note TEXT`)}`;
  if (recorded?.status === "open") return `${name}'s session has opened already: say it in its pane.`;
  return null;
}

/**
 * `keylight step note`: keeps a note for the next session of a later step,
 * the next session step to open unless one is named.
 */
export function noteStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  note: string,
  forStep: string | undefined,
): number {
  if (!note.trim()) throw new TaskError(`a note needs some text.\n${nextLine('keylight step note "TEXT"')}`);
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const record = TaskRecord.openOrCreate(taskFolder(repo, config, task), { checkout: repo.checkout }, settings);
  const workflow = record.resolved(settings);
  const target = forStep ?? nextSessionStep(record, workflow);
  if (!target) throw new TaskError(`${task} has no session step left to open, so nothing would take a note.`);
  const refusal = noteRefusal(workflow, target);
  if (refusal) throw new TaskError(refusal);
  record.keepNote(target, note, (recorded) => noteBlocked(target, recorded));
  const waiting = record.notes(target).length;
  const gets = waiting === 1 ? "it" : `all ${waiting} notes waiting for it, in order,`;
  console.log(`Kept a note for ${target}. Its session gets ${gets} when it opens.`);
  return 0;
}

/**
 * Concludes the step. A done step that has a next one ends its session for
 * the hand-off; the run's last keeps it open, since follow-up work happens
 * there, until the person quits it or the task continues on another workflow.
 */
async function finish(
  run: SessionRun,
  live: LiveSession | undefined,
  outcome: Outcome,
  checkTell: () => Promise<void>,
): Promise<Outcome> {
  const last = run.next === undefined && (outcome === "done" || outcome === "done-stop");
  if (!last) {
    if (live?.running) await live.child.end();
    return outcome;
  }
  const kept = live?.running ? ", and its session stays open" : "";
  reportStatus({ state: "done", message: `${run.name} is done${kept}` }, title(run));
  if (live?.running) await keepSession(run, live, checkTell);
  return outcome;
}

/**
 * Keeps the last step's session open until the person quits it, or until a
 * runner continuing the task on another workflow opens its step, which ends
 * it so that its pane closes.
 */
async function keepSession({ ctx, name }: SessionRun, live: LiveSession, checkTell: () => Promise<void>) {
  const pane = currentPane()!;
  ctx.record.recordRetained(pane, name);
  while (live.running) {
    // A sleep alone: racing the session's exit each pass would add a reaction to that one promise every time.
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
    ctx.record.reload();
    if (live.running && ctx.record.retained?.pane !== pane) {
      await live.child.end();
      break;
    }
    await checkTell();
  }
  ctx.record.releaseRetained(pane);
}

/**
 * What the step's session did under the runner this one replaces, when that
 * runner died with the step open. An outstanding tell or fresh decision
 * keeps it open. A delivery that needs no session can stand without resuming the same
 * harness or session. A step that stopped at a problem relaunches.
 */
function recoverOpenStep(
  { step, session, resumed }: SessionRun,
  previous: ReturnType<TaskRecord["step"]>,
  events: ReturnType<typeof eventReader>,
): Derived | undefined {
  if (previous?.status !== "open" || previous.queuedTell) return undefined;
  const replayed = deriveStepState(events(), step, previous);
  if (replayed.conclude && previous.answer?.outcome !== "open" && previous.answer) return replayed;
  if (previous.state?.is === "problem") return undefined;
  if (needsNoSession(replayed)) return replayed;
  return resumed && replayed.session === session.id ? replayed : undefined;
}

interface LiveSession {
  launch: string;
  child: StartedSession;
  running: boolean;
}

function launchSession({ name, cwd, env, ctx }: SessionRun, session: PreparedSession, resumed: boolean): LiveSession {
  const { record, folder } = ctx;
  const occurrence = record.step(name)?.occurrence;
  const launch = crypto.randomUUID();
  const runtime = stepHarness(session.env)?.tellRuntime;
  const directory = runtime?.open(launch, ctx.config.root, folder);
  appendEvent(folder, name, {
    event: "launch",
    launch,
    ...(directory && { directory }),
    session: session.id,
    pane: currentPane(),
    prompted: true,
    occurrence,
    ...(resumed && { resumed: true }),
  });
  record.recordState(name, { is: "working" });
  const sessionEnv = {
    ...env,
    ...session.env,
    ...(runtime && {
      KEYLIGHT_TELL_DIRECTORY: directory ?? "",
      KEYLIGHT_TELL_SESSION: session.id ?? "",
      KEYLIGHT_TELL_REX_SERVER: process.env.REX_SERVER ?? "",
    }),
    KEYLIGHT_STEP_LAUNCH: launch,
    ...(occurrence && { KEYLIGHT_STEP_OCCURRENCE: occurrence }),
  };
  let child: StartedSession;
  try {
    child = startSession(session, { cwd, env: sessionEnv });
  } catch (error) {
    if (directory) runtime?.close(launch, directory, folder);
    throw error;
  }
  const live: LiveSession = { launch, child, running: true };
  void live.child.exited.then((code) => {
    // Logged before the session counts as gone, so the exit is read before its absence.
    appendEvent(folder, name, { event: "exit", session: session.id, code, occurrence, launch });
    if (runtime && directory) {
      runtime.close(launch, directory, folder, (kind, payload) => recordHook(kind, payload, sessionEnv));
      record.reconcileTellEvents(name, eventReader(folder, name)());
    }
    live.running = false;
  });
  return live;
}

/** Opens the pane for `next` below this one, or returns why none could be. */
function openNextPane(ctx: RunContext, next: string, until: string, focus: boolean): string | null {
  // Claimed before the split, so the new pane's runner can take the task even if it starts before the split returns.
  const claim = ctx.record.takeRunner(undefined, () => null);
  try {
    openStepPane(ctx, claim, next, { side: "below", focus, range: { from: next, until } });
    return null;
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    return `no pane could be opened: ${err.message}`;
  }
}

/**
 * Whether the person's answer ended the session step concluded last at or
 * before `ended`. Found by when it concluded rather than by position: a
 * continued workflow skips done steps that may lie between it and `ended`.
 */
function endedByPerson(ctx: RunContext, ended: string): boolean {
  const { steps } = ctx.workflow;
  const concluded = steps.slice(0, steps.findIndex(({ name }) => name === ended) + 1).flatMap(({ name, step }) => {
    const record = step.skill ? ctx.record.step(name) : undefined;
    return record?.status === "done" ? [record] : [];
  });
  const last = concluded.reduce<StepRecord | undefined>(
    (latest, record) => (latest && latest.changedAt > record.changedAt ? latest : record),
    undefined,
  );
  return last?.answer?.outcome === "done";
}

/** The session a runner starts the step with, if any, given what the runner it replaces left. */
function firstLaunch(run: SessionRun, previous: StepRecord | undefined, replayed: Derived | undefined) {
  if (needsNoSession(replayed)) return undefined;
  // A session the person sent back while no runner ran is told so as it resumes.
  const sentBack = replayed && previous?.answer?.outcome === "open" ? run.session.id : undefined;
  return sentBack ? run.resumption(sentBack, SENT_BACK, run.notes) : run.session;
}

const needsNoSession = (derived: Derived | undefined) =>
  Boolean(derived?.conclude || derived?.state.is === "delivered" || derived?.awaitingDecision);

const title = ({ ctx, name }: SessionRun) => `${ctx.task} · ${name}`;

/** What Rex shows for a step in each state: the pane's tab and session are marked while it waits for the person. */
function programStatus(name: string, state: StepState): ProgramStatus {
  const blocked = (kind: "question" | "permission", message: string) => ({ state: "blocked" as const, kind, message });
  switch (state.is) {
    case "working":
      return { state: "working", message: `${name} is working` };
    case "waiting":
      return blocked("question", `${name} waits for you in its pane`);
    case "delivered":
      return blocked("question", `${name} is delivered: answer the supervisor`);
    case "held":
      return blocked("question", `${name} is held until you hand it back in the supervisor`);
    case "stalled":
      return blocked("question", `${name} stopped without delivering`);
    case "not-started":
      return blocked("permission", `${name} has not started: its harness may be asking something, or be slow to start`);
    case "permission":
      return blocked("permission", `${name} waits for a permission`);
    case "problem":
      return { state: "error", message: `${name} stopped: ${state.problem}` };
  }
}

/** Reports the step's state to Rex whenever it changes. */
function statusReporter(run: SessionRun): (state: StepState) => void {
  let last = "";
  return (state) => {
    const status = programStatus(run.name, state);
    if (JSON.stringify(status) === last) return;
    last = JSON.stringify(status);
    reportStatus(status, title(run));
  };
}

async function runSession(run: SessionRun): Promise<Outcome> {
  const { name, launch, session, ctx, step } = run;
  const { record } = ctx;
  const events = eventReader(ctx.folder, name);
  const previousLaunch = events().findLast((event) => event.event === "launch");
  const previousSession = record.step(name)?.session;
  if (previousLaunch?.launch && previousLaunch.directory && previousSession)
    HARNESSES[previousSession.harness].tellRuntime?.close(
      previousLaunch.launch,
      previousLaunch.directory,
      ctx.folder,
      replayHook(ctx.folder, name, previousSession.harness, previousLaunch),
    );
  record.recoverTellAttempts(name, events);
  const previous = run.fresh ? undefined : record.step(name);
  const replayed = recoverOpenStep(run, previous, events);
  const first = firstLaunch(run, previous, replayed);
  const startupProblem = first && sessionStartupProblem(first, run);
  if (startupProblem) return { problem: startupProblem };
  const continuing = previous?.status === "open";
  const priorSession = !first && previous?.session;
  record.openStep(
    name,
    priorSession
      ? { ...priorSession, id: replayed?.session ?? priorSession.id }
      : { harness: launch.harness, id: session.id },
    {
      continuing,
      taken: first ? run.notes : [],
      pane: currentPane(),
      sessionMode: { mode: step.mode, confirm: step.confirm },
    },
  );
  const live = first && launchSession(run, first, continuing && run.resumed && step.mode === "headless");
  // Past the launch, which throws when its program cannot be spawned, so a step that never starts leaves it open.
  if (record.retained) record.takeOverRetained();
  return trackSession(run, live, events);
}

function commitConclusion(run: SessionRun, events: ReturnType<typeof eventReader>, tracked: Tracked) {
  const problem = run.checkEvidence();
  const answer = tracked.recorded?.answer;
  let ready = false;
  run.ctx.record.finishStep(run.name, (current) => {
    if (current?.status !== "open" || current.occurrence !== tracked.recorded?.occurrence) return false;
    if (!sameAnswer(current.answer, answer)) return false;
    // A follow-up turn can start and finish during the evidence check.
    ready =
      !current.pendingTells &&
      !current.freshAnswer &&
      !current.checkingAnswer &&
      current.lastTell === tracked.recorded?.lastTell &&
      current.heldAt === tracked.recorded?.heldAt &&
      events() === tracked.events;
    return ready && !problem;
  });
  if (!ready) return undefined;
  return problem ? { problem } : tracked.conclude === "done-stop" && run.next ? "done-stop" : "done";
}

function launchAfterExit(run: SessionRun, queuedTell: boolean): LiveSession | { problem: string } {
  const {
    name,
    step,
    ctx: { record },
  } = run;
  const previous = record.step(name)?.session;
  const needsNewSession = previous !== undefined && previous.harness !== run.launch.harness;
  const id = needsNewSession ? undefined : previous?.id;
  if (!needsNewSession && !id)
    return { problem: "its session ended before its harness named it, so it cannot be resumed" };
  const notes = id ? record.notes(name) : run.notes;
  const next = id ? run.resumption(id, queuedTell ? "" : SENT_BACK, notes) : run.session;
  const problem = sessionStartupProblem(next, run);
  if (problem) return { problem };
  if (needsNewSession) record.openStep(name, { harness: run.launch.harness, id: next.id }, { continuing: true });
  const live = launchSession(run, next, id !== undefined && step.mode === "headless");
  record.takeNotes(name, notes);
  return live;
}

async function submitWaitingTell(
  run: SessionRun,
  live: LiveSession | undefined,
  events: ReturnType<typeof eventReader>,
  tracked: Tracked,
) {
  const record = run.ctx.record;
  const sample = await sampleTell(record, run.name, tracked);
  if (sample.canSubmit && sample.target.launch === live?.launch) {
    const read = tellAttemptReader(record.folder, run.name, events);
    const attempt = record.claimTellAttempt(sample.target, (previous) => sample.readyEvents(read(previous), true));
    if (attempt) {
      void Promise.resolve(sample.harness.submitTell(sample.target, attempt)).then((receipt) =>
        record.tellReceipt(attempt.ref, receipt, true),
      );
    }
  }
}

async function trackSession(
  run: SessionRun,
  live: LiveSession | undefined,
  events: ReturnType<typeof eventReader>,
): Promise<Outcome> {
  const {
    name,
    step,
    ctx: { record },
  } = run;
  const report = statusReporter(run);
  const checkTell = tellObservationMonitor(record, name, events);
  for (;;) {
    const sessionRunning = () => live?.running ?? false;
    const tracked = await trackStep({ events, name, step, record, sessionRunning, checkTell, report });
    if (tracked.submitTell) {
      await submitWaitingTell(run, live, events, tracked);
      await Bun.sleep(scaled(PASS_INTERVAL_MS));
      continue;
    }
    if (tracked.state.is === "problem") {
      if (live?.running) await live.child.end();
      return { problem: tracked.state.problem };
    }
    if (tracked.conclude) {
      const outcome = commitConclusion(run, events, tracked);
      if (outcome) return finish(run, live, outcome, () => checkTell(tracked.recorded, tracked.foreground));
      continue;
    }
    const next = launchAfterExit(run, !!tracked.recorded?.queuedTell);
    if ("problem" in next) return next;
    live = next;
  }
}

/** Reports to Rex that the run stopped, at `step` when it names one. */
function reportStopped(ctx: RunContext, step: string | undefined, problem: string) {
  const status = programStatus(step ?? ctx.task, { is: "problem", problem });
  reportStatus(status, step ? `${ctx.task} · ${step}` : ctx.task);
}

export const supervisedRun: RunMode = {
  begin(ctx: RunContext) {
    const pane = currentPane();
    if (!pane || !(process.stdin.isTTY && process.stdout.isTTY)) {
      throw new TaskError(`--supervised runs in a Rex pane with a terminal.\n${nextLine("keylight step open")}`);
    }
    const taken = runnerTaken(pane, paneLiveness(ctx.record.runner?.pane));
    ctx.record.takeRunner(pane, (runner, retained) => {
      const why = taken(runner, retained);
      return why && `${ctx.task} is already running: ${why}.`;
    });
  },
  recovery: "keylight step open",
  resumes: () => true,
  openingStep: openedStep,
  request(request, step) {
    const delivery = [DELIVER, ...(asksPerson(step) ? [CONFIRM] : [])];
    if (request.start) {
      return {
        ...request,
        supervised: true,
        start: { ...request.start, parts: [...request.start.parts, ...delivery] },
      };
    }
    const carryOn = step.mode === "headless" ? [CARRY_ON] : [];
    const message = [request.resume.message, ...carryOn, ...delivery].filter(Boolean).join("\n\n");
    return { ...request, supervised: true, resume: { ...request.resume, message } };
  },
  runSession,
  async afterStep(ctx, ended, next, until) {
    const interactive = ctx.workflow.steps.find(({ name }) => name === next)?.step.mode === "interactive";
    const problem = openNextPane(ctx, next, until, interactive && endedByPerson(ctx, ended));
    if (!problem) return "handed-off";
    ctx.record.recordStop(`${next} could not start: ${problem}`);
    reportStopped(ctx, next, problem);
    return { problem, next: "keylight step open" };
  },
  stopped(ctx, step, problem) {
    if (step && ctx.record.step(step)?.status === "open") ctx.record.recordState(step, { is: "problem", problem });
    else ctx.record.recordStop(step ? `${step} could not start: ${problem}` : problem);
    reportStopped(ctx, step, problem);
  },
  end(ctx) {
    ctx.record.releaseRunner(currentPane()!);
  },
};
