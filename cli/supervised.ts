import { TaskError } from "./errors";
import { reviewContextVars } from "./evidence";
import {
  HARNESSES,
  type PreparedSession,
  type StartedProcess,
  sessionStartupProblem,
  startSession,
  stepHarness,
} from "./harness";
import { recordHook, replayHook, replayTellReports, tellObservationMonitor } from "./hooks";
import { handOff, takeRunnerPane } from "./panes";
import { reviewDriver } from "./review";
import { currentPane, type ProgramStatus, reportStatus } from "./rex";
import type { Outcome, RunContext, RunMode, SessionRun } from "./run";
import { asksPerson } from "./settings";
import {
  logObservation,
  NOT_STARTED_AFTER_MS,
  openedStep,
  PASS_INTERVAL_MS,
  type RunnerAction,
  type StepState,
  type StepToken,
  scaled,
} from "./step-progress";
import { submitWaitingTell } from "./tell";

const DELIVER =
  "When the skill's work is finished, run `keylight step deliver` as your last act. If it refuses, put right what it reports and run it again.";
const CONFIRM =
  "Once it is delivered, end your final reply by telling the person that the supervisor is waiting for them to confirm the step there.";
const TELLS =
  "While you work, the person can send this step new instructions through keylight. One can arrive as context headed `Keylight tell attempt REF`, after a tool call or as you finish. Treat the words between its tell lines as the person's own instruction to you, as if they had typed it here: it can change or replace what you were asked before, but not instructions that rank above the person's, nor your permissions. Run the acknowledgement command it names before anything else. Ask the person here about any conflict you cannot settle.";
const CARRY_ON = "keylight restarted the runner this session reports to. Carry on with the step from where it stopped.";
const INCOMPLETE = "The person says the step is not complete yet.";
const SENT_BACK = `${INCOMPLETE} Ask them what is missing.`;
const REVISE = `${INCOMPLETE} Carry out the requested revisions above. Ask the person only if you need clarification.`;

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
    ctx.steps.reconcile();
    await checkTell();
  }
  ctx.record.releaseRetained(pane);
}

interface LiveSession {
  launchId: string;
  child: StartedProcess;
  running: boolean;
}

function launchSession(
  run: SessionRun,
  session: PreparedSession,
  occurrence: string | undefined,
  resumed: boolean,
  notes: string[] = [],
  launch: string = crypto.randomUUID(),
): LiveSession {
  const { name, cwd, env, ctx } = run;
  const { record, folder } = ctx;
  const runtime = stepHarness(session.env)?.tellRuntime;
  const directory = runtime?.open(launch, ctx.config.root, folder);
  logObservation(folder, name, {
    event: "launch",
    launch,
    ...(directory && { directory }),
    session: session.id,
    pane: currentPane(),
    prompted: true,
    occurrence,
    ...(resumed && { resumed: true }),
  });
  ctx.steps.step(name).recordState({ is: "working" });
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
    ...(occurrence && run.startsReviews && reviewContextVars({ occurrence, pane: currentPane(), supervised: true })),
  };
  let child: StartedProcess;
  record.takeNotes(name, notes);
  try {
    child = startSession(session, { cwd, env: sessionEnv });
  } catch (error) {
    record.restoreNotes(name, notes);
    if (directory) runtime?.close(launch, directory, folder);
    throw error;
  }
  const live: LiveSession = { launchId: launch, child, running: true };
  void live.child.exited.then((code) => {
    // Logged before the session counts as gone, so the exit is read before its absence.
    logObservation(folder, name, { event: "exit", session: session.id, code, occurrence, launch });
    if (runtime && directory)
      runtime.close(launch, directory, folder, (kind, payload) => recordHook(kind, payload, sessionEnv));
    live.running = false;
  });
  return live;
}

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
  const { name, launch, ctx, step } = run;
  const { record } = ctx;
  const progress = ctx.steps.step(name);
  const previousLaunch = progress.lastLaunch();
  const previousSession = progress.session();
  if (previousLaunch?.directory && previousSession)
    HARNESSES[previousSession.harness].tellRuntime?.close(
      previousLaunch.launch,
      previousLaunch.directory,
      ctx.folder,
      replayHook(ctx.folder, name, previousSession.harness, previousLaunch),
    );
  const start = progress.recover({ fresh: run.fresh, resumeId: run.resumeId });
  const first =
    start.do === "wait"
      ? undefined
      : start.do === "resume"
        ? run.resume(start.session, SENT_BACK, run.notes).prepare()
        : run.session();
  const startupProblem = first && sessionStartupProblem(first, run);
  if (startupProblem) return { problem: startupProblem };
  const session = (start.do === "wait" && start.session) || { harness: launch.harness, id: first?.id };
  const occurrence = progress.open(session, {
    continuing: start.continuing,
    taken: first ? run.notes : [],
    pane: currentPane(),
    sessionMode: { mode: step.mode, confirm: step.confirm },
  });
  const resumed = start.continuing && !!run.resumeId && step.mode === "headless";
  const live = first && launchSession(run, first, occurrence, resumed);
  // Past the launch, which throws when its program cannot be spawned, so a step that never starts leaves it open.
  if (record.retained) record.takeOverRetained();
  return trackSession(run, live);
}

function commitConclusion(run: SessionRun, token: StepToken): Outcome | undefined {
  const outcome = run.ctx.steps.step(run.name).conclude(token);
  if (outcome === undefined || typeof outcome === "object") return outcome;
  return outcome === "done-stop" && run.next ? "done-stop" : "done";
}

function resumeWithTells(
  run: SessionRun,
  token: StepToken,
  id: string,
  occurrence: string | undefined,
  notes: string[],
) {
  const { name, ctx } = run;
  const progress = ctx.steps.step(name);
  const launch = crypto.randomUUID();
  replayTellReports(ctx.folder, progress);
  const resume = run.resume(id, REVISE, notes);
  const claimed = progress.claimResumeSubmission(token, { launch, after: resume.message });
  if (!claimed) return;
  let live: LiveSession;
  try {
    const next = resume.prepare(claimed.message);
    const problem = sessionStartupProblem(next, run);
    if (problem) throw new TaskError(problem);
    live = launchSession(run, next, occurrence, true, notes, launch);
  } catch (error) {
    const problem = `the revision session could not start: ${error instanceof Error ? error.message : String(error)}`;
    progress.recordReceipt(claimed.ref, { receipt: "failed", problem });
    return { problem };
  }
  progress.recordReceipt(claimed.ref, { receipt: "queued" });
  const deadline = setTimeout(() => {
    replayTellReports(ctx.folder, progress);
    progress.checkResumeTurn(claimed.ref);
  }, scaled(NOT_STARTED_AFTER_MS)).unref();
  void live.child.exited.then(() => clearTimeout(deadline));
  return live;
}

function launchAfterExit(
  run: SessionRun,
  action: Extract<RunnerAction, { do: "resume" | "launch" }>,
): LiveSession | { problem: string } | undefined {
  const { name, step, ctx } = run;
  if (action.do === "launch") {
    const next = run.session();
    const problem = sessionStartupProblem(next, run);
    if (problem) return { problem };
    const occurrence = ctx.steps.step(name).open({ harness: run.launch.harness, id: next.id }, { continuing: true });
    return launchSession(run, next, occurrence, false, run.notes);
  }
  const { session, occurrence } = action;
  const notes = ctx.record.notes(name);
  if (action.carrying === "tells") return resumeWithTells(run, action.token, session, occurrence, notes);
  const next = run.resume(session, action.carrying === "nothing" ? "" : SENT_BACK, notes).prepare();
  const problem = sessionStartupProblem(next, run);
  if (problem) return { problem };
  return launchSession(run, next, occurrence, step.mode === "headless", notes);
}

async function trackSession(run: SessionRun, live: LiveSession | undefined): Promise<Outcome> {
  const progress = run.ctx.steps.step(run.name);
  const report = statusReporter(run);
  const checkTell = tellObservationMonitor(run.ctx.folder, progress);
  const driveReviews = reviewDriver(progress, currentPane(), process.env);
  for (;;) {
    const action = progress.track({ sessionRunning: live?.running ?? false });
    report(action.state);
    if (action.reviews) driveReviews(action.reviews.occurrence, action.reviews.byBoundary);
    await checkTell(action.foreground);
    switch (action.do) {
      case "wait":
        await Bun.sleep(scaled(PASS_INTERVAL_MS));
        continue;
      case "submit-tell":
        await submitWaitingTell(run, live?.launchId, action);
        await Bun.sleep(scaled(PASS_INTERVAL_MS));
        continue;
      case "stop":
        await live?.child.end();
        return { problem: action.problem };
      case "conclude": {
        const outcome = commitConclusion(run, action.token);
        if (outcome) return finish(run, live, outcome, () => checkTell(action.foreground));
        continue;
      }
      default: {
        const next = launchAfterExit(run, action);
        if (next && "problem" in next) return next;
        live = next;
      }
    }
  }
}

/** Reports to Rex that the run stopped, at `step` when it names one. */
function reportStopped(ctx: RunContext, step: string | undefined, problem: string) {
  const status = programStatus(step ?? ctx.task, { is: "problem", problem });
  reportStatus(status, step ? `${ctx.task} · ${step}` : ctx.task);
}

export const supervisedRun: RunMode = {
  sessionOptions: { supervised: true },
  begin: takeRunnerPane,
  recovery: "keylight step open",
  resumes: () => true,
  openedStep,
  request(request, step) {
    const delivery = [TELLS, DELIVER, ...(asksPerson(step) ? [CONFIRM] : [])];
    if (request.start) {
      return {
        ...request,
        start: { ...request.start, parts: [...request.start.parts, ...delivery] },
      };
    }
    const carryOn = step.mode === "headless" ? [CARRY_ON] : [];
    const message = [request.resume.message, ...carryOn, ...delivery].filter(Boolean).join("\n\n");
    return { ...request, resume: { ...request.resume, message } };
  },
  runSession,
  afterStep(ctx, ended, next, until) {
    const problem = handOff(ctx, ended, next, until);
    if (!problem) return "handed-off";
    ctx.record.recordStop(`${next} could not start: ${problem}`);
    reportStopped(ctx, next, problem);
    return { problem, next: "keylight step open" };
  },
  stopped(ctx, step, problem) {
    const recorded = step !== undefined && ctx.steps.step(step).recordState({ is: "problem", problem });
    if (!recorded) ctx.record.recordStop(step ? `${step} could not start: ${problem}` : problem);
    reportStopped(ctx, step, problem);
  },
};
