import type { Config } from "./config";
import { TaskError } from "./errors";
import { stepCwd, stepEnv, worktreeProblem } from "./evidence";
import { HARNESSES, sessionStartupProblem } from "./harness";
import { replayTellReports } from "./hooks";
import { documentedSteps, TaskRecord } from "./record";
import { harnessProgramStatus, isPaneAlive } from "./rex";
import type { SessionRun } from "./run";
import { nextLine, shellQuote, stepOpenCommand, stepReopenCommand } from "./say";
import { type LaunchSettings, resolveWorkflow, type Settings, type Step } from "./settings";
import {
  type ReviewerTellRoute,
  type RunnerAction,
  type TaskStep,
  type TellReadiness,
  taskSteps,
} from "./step-progress";
import { locateTask } from "./task";

/**
 * Whether the live session a tell would reach can take one: its runner's pane
 * is alive and its harness is ready, asked outside the record's lock.
 */
async function sampleTell(name: string, live: TellReadiness) {
  if ("problem" in live) return { problem: live.problem };
  const { pane, target } = live;
  const harness = HARNESSES[live.harness];
  let readiness: Awaited<ReturnType<typeof harness.readTellReadiness>>;
  try {
    if (!isPaneAlive(pane)) return { problem: `${name} has no live supervised runner.` };
    readiness = await harness.readTellReadiness(pane, live.activityAt, target);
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
  return { canSubmit: readiness === "idle", target, harness };
}

/** Why the reviewer a tell would reach cannot take one now: its pane is gone or shows a dialog. Asked outside the lock. */
function reviewerTellProblem(route: ReviewerTellRoute) {
  const { launch } = route;
  if (!launch) return undefined;
  const named = `The reviewer of review ${route.reviewNumber} for ${route.boundary}`;
  if (!isPaneAlive(launch.pane)) return `${named} has no live pane.`;
  const status = harnessProgramStatus(launch.pane, launch.harness);
  if (status?.state === "blocked")
    return `${named} has a ${status.kind ?? "question"} dialog open in pane ${launch.pane}.`;
}

export async function tellStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  name: string,
  instruction: string | { action: "resend" | "dismiss"; ref: string },
  reviewer?: string,
) {
  const { task, folder } = locateTask(config, named);
  const record = TaskRecord.open(folder);
  if (typeof instruction !== "string") {
    if (!record) throw new TaskError(`No tell attempt ${instruction.ref} was recorded for ${name}.`);
    const step = taskSteps(record, { task, settings }).step(name);
    replayTellReports(folder, step);
    console.log(step.decideSubmission(instruction.ref, instruction.action));
    return 0;
  }
  return acceptStepTell(record, settings, folder, task, name, instruction, reviewer);
}

async function acceptStepTell(
  record: TaskRecord | null,
  settings: Settings,
  folder: string,
  task: string,
  name: string,
  words: string,
  reviewer: string | undefined,
) {
  if (!words.trim()) throw new TaskError("a tell needs some text.");
  const { open, step } = openStep(record, settings, folder, task, name);
  if (reviewer !== undefined) return acceptReviewerTell(step, reviewer, words);
  const { id, exited } = await acceptTell(open, step, task, words);
  console.log(`Accepted tell ${id} for ${name}.`);
  if (exited) {
    const runner = open.runner?.pane;
    if (!runner || !isPaneAlive(runner)) console.log(nextLine(stepOpenCommand(task)));
  }
  return 0;
}

/** The open step a tell is for, with its record; refused, saying what to run instead, for one that is done or not yet open. */
function openStep(record: TaskRecord | null, settings: Settings, folder: string, task: string, name: string) {
  const workflow =
    record?.resolved(settings) ?? resolveWorkflow(settings, settings.defaults.workflow, settings.defaults.profile);
  const resolved = workflow.steps.find((candidate) => candidate.name === name);
  if (!resolved) throw new TaskError(`"${name}" is not a step of the ${workflow.workflow} workflow.`);
  if (!resolved.step.skill) throw new TaskError(`${name} is a code step and opens no session.`);
  const step = record && taskSteps(record, { task, settings, workflow }).step(name);
  const done = record?.isDone(name) ?? documentedSteps(folder, workflow, settings).includes(name);
  if (done) {
    if (!step?.session()?.id) throw new TaskError(`${name} is done and has no recorded session to reopen.`);
    const command = stepReopenCommand(task, name);
    throw new TaskError(`${name} is done.\n${nextLine(command)}`);
  }
  if (!record || !step || step.status().is !== "open") {
    const command = shellQuote(["keylight", "step", "note", "--task", task, `--step=${name}`, "TEXT"]);
    throw new TaskError(`${name} has not opened.\n${nextLine(command)}`);
  }
  return { open: record, step };
}

/** Accepts a tell for the step's reviewer of `boundary`, once its pane, while a round runs there, can take one. */
function acceptReviewerTell(step: TaskStep, boundary: string, words: string) {
  const route = step.resolveReviewerRoute(boundary);
  const problem = reviewerTellProblem(route);
  if (problem) throw new TaskError(problem);
  const id = step.acceptReviewerTell(route, words);
  console.log(`Accepted tell ${id} for ${step.name}'s ${boundary} reviewer (review ${route.reviewNumber}).`);
  return 0;
}

function checkResume(record: TaskRecord, task: string, name: string, step: Step, launch: LaunchSettings, id: string) {
  const missing = step.in === "worktree" && worktreeProblem(record);
  if (missing) throw new TaskError(missing.problem);
  const prepared = HARNESSES[launch.harness].prepare({
    task,
    folder: record.folder,
    step: name,
    mode: step.mode,
    supervised: true,
    launch,
    resume: { id },
  });
  const env = stepEnv({ task, folder: record.folder, record }, name);
  const problem = sessionStartupProblem(prepared, { cwd: stepCwd(step, record), env });
  if (problem) throw new TaskError(problem);
}

async function acceptTell(record: TaskRecord, step: TaskStep, task: string, words: string) {
  const route = step.resolveTellRoute();
  if (route.via === "resume") {
    checkResume(record, task, step.name, route.step, route.launch, route.session);
    return { id: step.acceptTell(route.token, words), exited: true };
  }
  const sample = await sampleTell(step.name, route.live);
  if (!sample.target) throw new TaskError(sample.problem);
  return { id: step.acceptTell(route.token, words, sample.target), exited: false };
}

/** Claims and submits the waiting tells when the runner's live session is idle in the launch the runner started. */
export async function submitWaitingTell(
  run: SessionRun,
  launch: string | undefined,
  action: Extract<RunnerAction, { do: "submit-tell" }>,
) {
  const sample = await sampleTell(run.name, action.live);
  if (!sample.canSubmit || sample.target.launch !== launch) return;
  const step = run.ctx.steps.step(run.name);
  replayTellReports(run.ctx.folder, step);
  const attempt = step.claimSubmission(action.token, sample.target);
  if (attempt) {
    void Promise.resolve(sample.harness.submitTell(sample.target, attempt)).then((receipt) =>
      step.recordReceipt(attempt.ref, receipt),
    );
  }
}
