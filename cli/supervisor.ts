import type { Config } from "./config";
import { TaskError } from "./errors";
import { stepHarness } from "./harness";
import { TaskRecord } from "./record";
import { isPaneAlive } from "./rex";
import { nextLine, shellQuote, stepAnswerCommand, stepOpenCommand, stepReleaseCommand } from "./say";
import { asksPerson, type ResolvedStep, type ResolvedWorkflow, type Settings } from "./settings";
import { type AnswerOutcome, acknowledgeAttempt, openedStep, type TaskStep, taskSteps } from "./step-progress";
import { currentRepo, currentTask, locateTask, taskFolder } from "./task";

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
  const delivered = taskSteps(record, { task, settings })
    .step(name)
    .deliver({ session: harness.sessionId(env), occurrence, launch: env.KEYLIGHT_STEP_LAUNCH });
  if ("problem" in delivered)
    throw new TaskError(`${name} is not finished: ${delivered.problem}. Put that right, then deliver it again.`);
  if ("refused" in delivered) throw new TaskError(`${name} cannot be delivered yet: ${delivered.refused}`);
  const { step, pending } = delivered;
  const then = asksPerson(step)
    ? "Once this turn ends, it waits for the person to confirm it in the supervisor."
    : step.mode === "interactive"
      ? "keylight concludes it once this turn ends."
      : `keylight concludes it once this turn ends and any hold is cleared with ${stepReleaseCommand(task, name)}.`;
  console.log(
    `${name} is delivered. ${pending ? "It stays open for outstanding tells and any fresh completion answer." : then}`,
  );
  return 0;
}

/** `keylight step ack`, run by a supervised session as its first act on a mid-turn tell. */
export function acknowledgeTell(env: Record<string, string | undefined>, ref: string): number {
  const { KEYLIGHT_TASK_FOLDER: folder, KEYLIGHT_STEP: name } = env;
  const harness = stepHarness(env);
  if (!folder || !name || !harness)
    throw new TaskError("keylight step ack is run by a supervised step's session, for a tell passed to it.");
  const launched = {
    occurrence: env.KEYLIGHT_STEP_OCCURRENCE,
    launch: env.KEYLIGHT_STEP_LAUNCH,
    session: harness.sessionId(env),
  };
  console.log(acknowledgeAttempt(folder, name, launched, ref));
  return 0;
}

const isAnswer = (word: string): word is AnswerOutcome => ["done", "done-stop", "open"].includes(word);

interface OpenStep {
  task: string;
  folder: string;
  record: TaskRecord;
  workflow: ResolvedWorkflow;
  step: ResolvedStep;
  progress: TaskStep;
}

/** The task's open step, for what the person says about it; refused when it has none. */
function findOpenStep(config: Config, settings: Settings, named: string | undefined, target?: string): OpenStep {
  const { task, folder } = locateTask(config, named);
  const record = TaskRecord.open(folder);
  const workflow = record?.resolved(settings);
  const step =
    target === undefined
      ? workflow && record?.supervisedStep(workflow)
      : workflow?.steps.find((s) => s.name === target);
  const progress = record && step && taskSteps(record, { task, settings, workflow }).step(step.name);
  if (!record || !workflow || !step || !progress || progress.status().is !== "open")
    throw new TaskError(`${task} has no open step${target ? ` named ${target}` : " to answer"}.`);
  return { task, folder, record, workflow, step, progress };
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
  const { step, progress } = open;
  if (progress.answer(word).deferred) {
    console.log(`Kept ${step.name} open. A tell requires a fresh completion answer after its turn.`);
    return 0;
  }
  acknowledge(open, `Answered ${word} for ${step.name}`, "acts on it");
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
  const { task, record, step, progress } = open;
  const active = openedStep(step.step, progress.session());
  if (active.mode !== "headless") {
    const refusal = `${target} is interactive. Holds apply to autonomous steps.`;
    const canAnswer = asksPerson(active) && record.supervisedStep(open.workflow)?.name === target;
    throw new TaskError(canAnswer ? `${refusal}\n${nextLine(stepAnswerCommand(task))}` : refusal);
  }
  let changed: boolean;
  if (hold) {
    const { token, pane } = progress.holdTarget();
    changed = progress.hold(token, pane !== undefined && isPaneAlive(pane));
  } else changed = progress.release();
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
  const waiting = ({ name, step }: ResolvedStep) => step.skill && !record.recordedSteps().includes(name);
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

/** Why step `name`, open or done, takes no note: no session of it is still to open in the run. */
function noteBlocked(task: string, name: string, note: string, status: "open" | "done"): string {
  if (status === "done")
    return `${name} is done, and no session of it opens again in the run.\n${nextLine(`keylight step reopen ${name} --note TEXT`)}`;
  const tell = shellQuote(["keylight", "step", "tell", "--task", task, "--", name, note]);
  return `${name}'s session has opened already. Give it the instruction in its session for a manual run, or use this command for a supervised run.\n${nextLine(tell)}`;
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
  const opened = record.keepNoteUnlessOpened(target, note);
  if (opened) throw new TaskError(noteBlocked(task, target, note, opened));
  const waiting = record.notes(target).length;
  const gets = waiting === 1 ? "it" : `all ${waiting} notes waiting for it, in order,`;
  console.log(`Kept a note for ${target}. Its session gets ${gets} when it opens.`);
  return 0;
}
