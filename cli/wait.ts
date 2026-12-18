// What a task needs from its supervisor, and `keylight task wait`, which the
// supervisor keeps running in the background. The wait reports a condition
// once. The task record keeps the last condition, and the last confirmed
// permission prompt reported from each step's event log. Tell reports are acknowledged by attempt and outcome.

import type { Config } from "./config";
import { documentsIn, stepDocument } from "./documents";
import { TaskError } from "./errors";
import { currentSession } from "./harness";
import { runnerTaken } from "./panes";
import { TaskRecord } from "./record";
import { currentPane, paneLivenessOnce } from "./rex";
import { nextLine, stepAnswerCommand, stepOpenCommand, stepReleaseCommand } from "./say";
import type { ResolvedStep, ResolvedWorkflow, Settings, Step } from "./settings";
import {
  openedStep,
  PASS_INTERVAL_MS,
  type StepCondition,
  scaled,
  type TaskStep,
  type TaskSteps,
  taskSteps,
} from "./step-progress";
import { currentRepo, currentTask, taskFolder } from "./task";

export interface Condition {
  /** Names the condition: what the record keeps once it is reported. */
  key: string;
  line: string;
  /** The command that carries the task on, when it waits on the person. */
  next?: string;
  permissionPrompt?: { step: string; id: string; pane?: string };
}

/** How the supervisor hears the open step's condition, with the command that carries it on. */
function openStepCondition(
  task: string,
  { name, step }: ResolvedStep,
  progress: TaskStep,
  condition: StepCondition | null,
  folder: string,
  settings: Settings,
  pane: string,
): Condition | null {
  if (!condition) return null;
  const { key } = condition;
  switch (condition.is) {
    case "problem":
      return { key, line: `${name} stopped at a problem: ${condition.problem}.`, next: stepOpenCommand(task) };
    case "confirmation":
      return { key, ...deliveryCondition(task, name, step, folder, settings) };
    case "permission":
      return {
        key,
        line: `${name} waits at a permission prompt in pane ${pane}.`,
        permissionPrompt: { step: name, id: condition.request, pane },
      };
    case "fresh-answer":
      return { key, line: `${name} awaits the person's fresh completion decision.`, next: stepAnswerCommand(task) };
    case "reviewer-trust":
      return { key, line: condition.line };
  }
  return { key, ...sessionCondition(task, name, openedStep(step, progress.session()), condition, pane) };
}

function deliveryCondition(task: string, name: string, step: Step, folder: string, settings: Settings) {
  const document = stepDocument(step, documentsIn(folder, settings));
  return {
    line: `${name} is delivered and awaits the person's confirmation${document ? `: ${document}` : ""}.`,
    next: stepAnswerCommand(task),
  };
}

/** What an open step's live session needs from the person, if anything, while it is neither delivered nor stopped. */
function sessionCondition(
  task: string,
  name: string,
  step: Step,
  condition: Extract<StepCondition, { is: "held" | "stalled" | "not-started" | "working" | "waiting" }>,
  pane: string,
): Omit<Condition, "key"> {
  switch (condition.is) {
    case "held":
      return {
        line: `${name} is held in pane ${pane}${condition.delivered ? " and has delivered" : ""}.`,
        next: stepReleaseCommand(task, name),
      };
    case "stalled":
      return {
        line: `${name} stalled in pane ${pane}: its session stopped without delivering. The person can carry it on there, or say it is done.`,
        next: stepAnswerCommand(task, "done"),
      };
    case "not-started":
      return {
        line: `${name} has not started in pane ${pane}: no hook has reported from its session. Its harness may be asking there, such as to trust the folder or keylight's hooks, or may be slow to start. The wait reports when it starts.`,
      };
  }
  const line =
    step.mode === "interactive"
      ? `${name} is open in pane ${pane} for the person to work in.`
      : `${name} is working in pane ${pane}.`;
  return { line };
}

/**
 * What the task needs now, worked out from its record, its workflow as
 * resolved, and whether its runner's pane is alive. Null while a runner is
 * opening a step's pane, or starting in it and yet to open the step again, so
 * a hand-off is never reported as a stop and a replaced runner's last state is
 * not reported as the new one's. A stop recorded since a runner last took the
 * task is the latest word on it.
 */
export function taskCondition(
  task: string,
  record: TaskRecord,
  workflow: ResolvedWorkflow,
  settings: Settings,
  alive: (pane: string) => boolean,
): Condition | null {
  const runner = record.runningStep(workflow);
  const running = runner && alive(runner.pane) ? runner : undefined;
  const current = running ?? record.supervisedStep(workflow);
  if (!current)
    return { key: `finished:${record.workflow}`, line: `${task}: the ${record.workflow} workflow is finished.` };
  const progress = taskSteps(record, { task, settings, workflow }).step(current.name);
  const status = progress.status();
  const open = status.is === "open";
  if (open && running)
    return status.changedAt < running.since
      ? null
      : openStepCondition(task, current, progress, progress.condition(), record.folder, settings, running.pane);
  if (runnerTaken(undefined, alive)(record.runner, record.retained)) return null;
  return conditionWithoutRunner(task, current, progress, open, record, settings);
}

/** What a step no live runner drives needs: its problem, a runner, or what stopped the run before it. */
function conditionWithoutRunner(
  task: string,
  current: ResolvedStep,
  progress: TaskStep,
  open: boolean,
  record: TaskRecord,
  settings: Settings,
): Condition | null {
  const { name } = current;
  const why = record.stopped;
  const condition = open && !why ? progress.condition() : null;
  if (condition?.is === "problem")
    return openStepCondition(task, current, progress, condition, record.folder, settings, "");
  if (open && !why)
    return {
      key: `${name}:no-pane`,
      line: `${name} is open, and no runner is running it.`,
      next: stepOpenCommand(task),
    };
  return {
    key: `stopped-before:${name}${record.stoppedAt ? `:${record.stoppedAt}` : ""}`,
    line: `Stopped before ${name}${why ? `: ${why}` : ""}.`,
    next: "keylight step open",
  };
}

/**
 * A step that picks up again after a condition the supervisor heard about, or
 * an interactive session idle in its pane as it ordinarily is: no news for the
 * supervisor. A session, or a step's reviewer, that starts after it was
 * reported as asking something in its pane is news, since the supervisor may
 * still be asking the person to answer there.
 */
function resumesTold(key: string, told: string | undefined): boolean {
  const [step, state] = key.split(":");
  const [toldStep, toldState] = told?.split(":") ?? [];
  const askedThere = toldState === "not-started" || toldState === "reviewer-trust";
  return (state === "working" || state === "waiting") && toldStep === step && !askedThere;
}

interface Waiter {
  task: string;
  pane: string;
  session?: string;
}

function notSupervising({ task, pane }: Waiter, supervisor: string | undefined): TaskError {
  if (supervisor === pane)
    return new TaskError(`another session in this pane supervises ${task}.\n${nextLine("keylight step open")}`);
  return supervisor
    ? new TaskError(`${task} is supervised from pane ${supervisor}.`)
    : new TaskError(`this pane does not supervise ${task}.\n${nextLine("keylight step open")}`);
}

/** Wakes the supervisor's session with the text, for a harness that a finished background command does not wake. */
function wake(text: string): string | null | undefined {
  const session = currentSession(process.env);
  return session?.harness.wake(session.id, `keylight task wait: ${text}`);
}

/** Prints the report and wakes the supervisor's session. */
function sendReport(condition: Pick<Condition, "line" | "next">): boolean {
  const text = [condition.line, ...(condition.next ? [nextLine(condition.next)] : [])].join("\n");
  console.log(text);
  const failed = wake(text);
  if (!failed) return true;
  console.error(`keylight: could not wake this session: ${failed}. The next keylight task wait reports it again.`);
  return false;
}

function report(record: TaskRecord, waiter: Waiter, condition: Condition): number {
  if (!sendReport(condition)) return 1;
  if (!record.recordTold(waiter.pane, condition.key, waiter.session))
    throw notSupervising(waiter, TaskRecord.open(record.folder)?.supervisor?.pane);
  return 0;
}

function reportPermission(
  record: TaskRecord,
  waiter: Waiter,
  { step, id, pane }: NonNullable<Condition["permissionPrompt"]>,
): number | null {
  if (!record.claimPermissionReport(waiter.pane, step, id, waiter.session)) return null;
  const place = pane ? `pane ${pane}` : "the step's pane";
  let delivered = false;
  try {
    delivered = sendReport({ line: `${step} had a confirmed permission prompt. Check ${place} if it is still open.` });
    return delivered ? 0 : 1;
  } finally {
    record.finishPermissionReport(waiter.pane, step, id, delivered, waiter.session);
  }
}

/** Who a tell attempt went to, as a report names it: the step's session, or its reviewer of a numbered review. */
function recipientOf({ step, reviewNumber, boundary }: NonNullable<ReturnType<TaskSteps["nextTellReport"]>>) {
  if (reviewNumber === undefined) return { who: step, whose: `${step}'s`, review: "" };
  const who = `${step}'s ${boundary ?? "closed"} reviewer`;
  return { who, whose: `${who}'s`, review: ` Review ${reviewNumber}.` };
}

function reportTell(steps: TaskSteps, waiter: Waiter, attempt: NonNullable<ReturnType<TaskSteps["nextTellReport"]>>) {
  const { ref, tells, outcome, turnOutcome, problem, hook } = attempt;
  const claim = steps.claimTellReport(waiter, ref, outcome);
  if (!claim) return null;
  const fresh = claim.freshAnswer;
  const { who, whose, review } = recipientOf(attempt);
  const reviewer = attempt.reviewNumber !== undefined;
  let delivered = false;
  try {
    const interrupted = !!hook && (turnOutcome === "aborted" || turnOutcome === "interrupted");
    const afterInterrupt = reviewer
      ? "The reviewer is asked to answer its round again once it is idle."
      : "The step needs a fresh delivery, or the person can finish it explicitly.";
    const lines = {
      "ack-received": `${who} acknowledged mid-turn tell attempt ${ref} in turn ${attempt.turn}. The wait reports how that turn ends.`,
      "turn-ended": interrupted
        ? `${whose} turn for tell attempt ${ref} was interrupted. ${afterInterrupt}`
        : `${whose} turn for tell attempt ${ref} ended.`,
      "turn-end-uncertain": `${whose} original tell attempt ${ref} reached turn ${attempt.turn}, whose end is uncertain.`,
      following: `${whose} original tell attempt ${ref} reached turn ${attempt.turn}. Following that turn.`,
      uncertain: `The outcome of ${whose} tell attempt ${ref} is uncertain${(hook || reviewer) && problem ? `: ${problem}` : ""}.`,
      failed: `Submission of ${whose} tell attempt ${ref} failed.`,
    };
    const choice = claim.choice;
    const line = [`${lines[outcome]}${review} Tells: ${tells.join(", ")}.`, ...(choice?.words ?? [])].join("\n");
    const choose = choice ? `Ask the person whether to resend or dismiss tell attempt ${choice.ref}.` : undefined;
    delivered = sendReport({
      line: fresh ? `${line} Ask the person for a fresh completion decision.` : line,
      next: fresh ? stepAnswerCommand(waiter.task) : choose,
    });
    return delivered ? 0 : 1;
  } finally {
    steps.finishTellReport(waiter, claim, delivered);
  }
}

/** One look at the task: the exit status once something new was reported, or null to look again. */
function reportNextCondition(record: TaskRecord | null, waiter: Waiter, settings: Settings): number | null {
  const supervisor = record?.supervisor;
  if (!record || !supervisor || !record.supervises(waiter.pane, waiter.session))
    throw notSupervising(waiter, supervisor?.pane);
  const steps = taskSteps(record, { task: waiter.task, settings });
  const attempt = steps.nextTellReport();
  if (attempt) return reportTell(steps, waiter, attempt);
  const prompt = steps.nextPermissionPrompt(record.permissionReports);
  if (prompt) return reportPermission(record, waiter, prompt);
  const condition = taskCondition(waiter.task, record, record.resolved(settings), settings, paneLivenessOnce());
  // A runner that concludes its step and exits while Rex is asked would otherwise look like one that died.
  if (!condition || condition.key === supervisor.told || record.changedSince()) return null;
  if (condition.permissionPrompt) {
    const { step, id } = condition.permissionPrompt;
    // A replacement supervisor also hears about a prompt still showing in the step pane.
    return record.permissionReports[step] === id && supervisor.permissionReports?.[step] !== id
      ? reportPermission(record, waiter, condition.permissionPrompt)
      : null;
  }
  if (!resumesTold(condition.key, supervisor.told)) return report(record, waiter, condition);
  record.recordTold(waiter.pane, condition.key, waiter.session);
  return null;
}

/**
 * `keylight task wait`: blocks until the task needs something its supervisor
 * has not been told, prints it and wakes the supervisor's session. Exits when
 * this pane stops supervising the task. An error that ends the wait wakes the
 * session too, so a supervisor that only hears through the wake learns its wait is gone.
 */
export async function waitForTask(config: Config, settings: Settings, named: string | undefined): Promise<number> {
  const pane = currentPane();
  if (!pane)
    throw new TaskError(`keylight task wait reports to the supervisor's Rex pane, and this is not a Rex pane.`);
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  try {
    let record = TaskRecord.open(folder);
    // A pane-only registration accepts a wait from any session in that pane.
    const session = record?.supervisor?.session === undefined ? undefined : currentSession(process.env)?.key;
    const waiter = { task, pane, session };
    for (;;) {
      const reported = reportNextCondition(record, waiter, settings);
      if (reported !== null) return reported;
      await Bun.sleep(scaled(PASS_INTERVAL_MS));
      if (!record?.reload()) record = null;
    }
  } catch (error) {
    wake((error as Error).message);
    throw error;
  }
}
