import type { Config } from "./config";
import { TaskError } from "./errors";
import { stepCwd, stepEnv, worktreeProblem } from "./evidence";
import { HARNESSES, sessionStartupProblem } from "./harness";
import { tellAttemptReader } from "./hooks";
import { documentedSteps, openedStep, TaskRecord } from "./record";
import { isPaneAlive } from "./rex";
import type { SessionRun } from "./run";
import { nextLine, shellQuote, stepOpenCommand } from "./say";
import { type Launch, type ResolvedStep, resolveWorkflow, type Settings, type Step } from "./settings";
import { deriveStepState, eventReader, type StepEvent } from "./step-progress";
import { currentRepo, currentTask, taskFolder } from "./task";
import type { Tracked } from "./track";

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
  return acceptStepTell(record, settings, folder, task, name, instruction);
}

function stepReopenCommand(task: string, name: string) {
  return shellQuote(["keylight", "step", "reopen", "--task", task, ...(name.startsWith("-") ? ["--"] : []), name]);
}

async function acceptStepTell(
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
  const done = record?.isDone(name) ?? documentedSteps(folder, workflow, settings).includes(name);
  if (done) {
    if (!record?.step(name)?.session?.id) throw new TaskError(`${name} is done and has no recorded session to reopen.`);
    const command = stepReopenCommand(task, name);
    throw new TaskError(`${name} is done.\n${nextLine(command)}`);
  }
  const opening = record?.step(name);
  if (!record || opening?.status !== "open") {
    const command = shellQuote(["keylight", "step", "note", "--task", task, `--step=${name}`, "TEXT"]);
    throw new TaskError(`${name} has not opened.\n${nextLine(command)}`);
  }
  const { id, exited } = await acceptForOpening(record, resolved, opening, task, words);
  console.log(`Accepted tell ${id} for ${name}.`);
  if (exited) {
    const runner = record.runner?.pane;
    if (!runner || !isPaneAlive(runner)) console.log(nextLine(stepOpenCommand(task)));
  }
  return 0;
}

function checkResume(record: TaskRecord, task: string, name: string, step: Step, launch: Launch, id: string) {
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

async function acceptForOpening(
  record: TaskRecord,
  resolved: ResolvedStep,
  opening: NonNullable<ReturnType<TaskRecord["step"]>>,
  task: string,
  words: string,
) {
  const { name } = resolved;
  if (opening.answer && opening.answer.outcome !== "open") throw new TaskError(`${name} has already been confirmed.`);
  const events = eventReader(record.folder, name);
  const observed = events();
  const active = openedStep(resolved.step, opening);
  const derived = deriveStepState(observed, active, opening);
  const exited = derived.cleanExit;
  let id: string;
  if (exited && (derived.awaitingConfirmation || exited.withdrawn)) {
    const session = exited.session;
    const launch = resolved.launch;
    if (
      !session ||
      opening.session?.id !== session ||
      !opening.occurrence ||
      !launch ||
      opening.session.harness !== launch.harness
    )
      throw new TaskError(`${name} has no identifiable recorded conversation to resume with its configured harness.`);
    checkResume(record, task, name, active, launch, session);
    const target = { step: name, occurrence: opening.occurrence, session, launch: exited.launch };
    id = record.acceptTell(target, words, (current) => {
      if (events() !== observed) return false;
      const latest = deriveStepState(observed, active, current);
      if (latest.cleanExit?.withdrawn) return true;
      if (!latest.awaitingConfirmation) return false;
      return { eventCount: observed.length, exitedLaunch: exited.launch };
    });
  } else {
    const sample = await sampleTell(record, name, { ...derived, events: observed, recorded: opening });
    if (!sample.target) throw new TaskError(sample.problem);
    id = record.acceptTell(sample.target, words, (current) => {
      const latest = sample.readyEvents(events());
      if (!latest) return false;
      return deriveStepState(latest, active, current).awaitingConfirmation ? { eventCount: latest.length } : true;
    });
  }
  return { id, exited };
}

export async function submitWaitingTell(
  run: SessionRun,
  launch: string | undefined,
  events: ReturnType<typeof eventReader>,
  tracked: Tracked,
) {
  const record = run.ctx.record;
  const sample = await sampleTell(record, run.name, tracked);
  if (sample.canSubmit && sample.target.launch === launch) {
    const read = tellAttemptReader(record.folder, run.name, events);
    const attempt = record.claimTellAttempt(sample.target, (previous) => sample.readyEvents(read(previous), true));
    if (attempt) {
      void Promise.resolve(sample.harness.submitTell(sample.target, attempt)).then((receipt) =>
        record.tellReceipt(attempt.ref, receipt, true),
      );
    }
  }
}
