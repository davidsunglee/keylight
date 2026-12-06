// What an open step's supervised session has done, worked out from its event
// log. The runner keeps no state of its own: a runner that replaces another
// reads the same log and reaches the same conclusion.

import type { eventReader, StepEvent, tellObservationMonitor } from "./events";
import type { StepProgress, StepState, TaskRecord } from "./record";
import { asksPerson, type Step } from "./settings";

/** How often the runner and `keylight task wait` look again. */
export const PASS_INTERVAL_MS = 250;
/** How long after its launch a session that has sent no hook counts as not started. */
export const NOT_STARTED_AFTER_MS = 15_000;

/** A wait in milliseconds, scaled by KEYLIGHT_WAIT_SCALE so tests can shorten every wait together. */
export function scaled(ms: number): number {
  return ms * Number(process.env.KEYLIGHT_WAIT_SCALE || 1);
}

export interface Derived {
  state: StepState;
  /** An interactive delivery can still await confirmation underneath a permission picker. */
  awaitingConfirmation?: true;
  /** The session the latest launch reports as, once a line names it. */
  session?: string;
  cleanExit?: { launch: string; session?: string; withdrawn: boolean };
  /** The live launch whose opening prompt reached its pane. */
  foreground?: { pane: string; launch: string; directory?: string; activityAt?: string };
  /** How the runner concludes the step now, once its evidence is checked. */
  conclude?: "done" | "done-stop";
  /** A finished delivery waiting for a release or an answer check, even without a live session. */
  awaitingDecision?: true;
}

/** What the latest launch's session has done. */
interface Launched {
  /** When the runner launched it, and whether with a message, which its first prompt is. */
  launch?: Extract<StepEvent, { event: "launch" }>;
  firstInOccurrence?: boolean;
  openingPrompt?: boolean;
  foregroundTurn?: string;
  /** Latest observed activity since the foreground prompt, until its matching stop. */
  foregroundActivityAt?: string;
  session?: string;
  /** A hook or delivery from this launch named its conversation. */
  observedSession?: string;
  /** Whether any hook has reported from it. */
  heard: boolean;
  /** The runner's own message is yet to reach it. */
  awaitingOwn: boolean;
  deliveryTurns?: Set<string | undefined>;
  /** When its delivery first finished, by its turn ending or a clean exit. */
  finishedAt?: string;
  /** Its turn has ended and nothing has happened since. */
  idle: boolean;
  /** The background work its last turn end listed. */
  background: number;
  /** How it exited, and whether that was after the person last sent its delivery back. */
  exit?: { code: number; at: string; standing: boolean; launch: string };
  permissionPrompt?: string;
}

function launched(launch?: Launched["launch"]): Launched {
  const prompted = launch?.prompted ?? false;
  return {
    launch,
    heard: false,
    awaitingOwn: prompted,
    idle: false,
    background: 0,
  };
}

function endTurn(session: Launched, event: Extract<StepEvent, { event: "turn-end" }>) {
  const foreground = session.foregroundTurn === event.turn;
  if (session.deliveryTurns?.has(event.turn)) session.finishedAt ??= event.at;
  if (!foreground) return;
  session.idle = true;
  session.foregroundActivityAt = undefined;
  session.background = event.background ?? 0;
  session.permissionPrompt = undefined;
}

function identifiesLaunch(session: Launched, event: StepEvent) {
  if (event.launch === session.launch?.launch) return true;
  // A delivery can omit the launch ID. Until a second launch, its occurrence identifies the sender.
  return event.event === "delivery" && !event.launch && session.firstInOccurrence;
}

function applyHook(session: Launched, event: StepEvent, standing: boolean) {
  session.heard = true;
  const named = identifiesLaunch(session, event) && event.session;
  if (named) session.observedSession = named;
  if (event.event === "turn-end") return endTurn(session, event);
  if (event.event === "prompt" || session.foregroundActivityAt) session.foregroundActivityAt = event.at;
  session.idle = false;
  if (event.event === "prompt") {
    session.foregroundTurn = event.turn;
    if (session.awaitingOwn) {
      session.awaitingOwn = false;
      session.openingPrompt = Boolean(named);
    }
    // A prompt logged without saying who wrote it is counted as the person's.
    else if (event.by !== "harness") {
      // Interrupting a permission prompt fires no hook, so the person's next prompt is the first sign it was answered.
      session.permissionPrompt = undefined;
    }
  } else if (event.event === "delivery") {
    if (standing) {
      session.deliveryTurns ??= new Set();
      session.deliveryTurns.add(session.foregroundTurn);
    }
    session.permissionPrompt = undefined;
  } else if (event.event === "permission-prompt") session.permissionPrompt = event.id;
  else if (event.event === "tool-end") session.permissionPrompt = undefined;
}

function nextLaunch(event: Extract<StepEvent, { event: "launch" }>, previous: Launched | undefined): Launched {
  const session = launched(event);
  session.firstInOccurrence = !!event.occurrence && !previous?.launch;
  session.session = event.session;
  if (event.resumed && previous && event.session === previous.session) session.finishedAt = previous.finishedAt;
  return session;
}

function readLaunches(
  events: StepEvent[],
  occurrence: string | undefined,
  sentBack: string | undefined,
  withdrawn = 0,
) {
  let latest = launched();
  const standing = (index: number, at: string) => index >= withdrawn && (sentBack === undefined || at > sentBack);
  for (const [index, event] of events.entries()) {
    if (event.occurrence !== occurrence) continue;
    if (event.event === "launch") {
      latest = nextLaunch(event, latest);
      continue;
    }
    if (occurrence && !latest.launch) continue;
    if (event.launch && event.launch !== latest.launch?.launch) continue;
    latest.session ??= event.session;
    if (latest.session && event.session && event.session !== latest.session) continue;
    applyObservation(latest, event, standing(index, event.at), index);
  }
  return latest;
}

function applyObservation(latest: Launched, event: StepEvent, standing: boolean, index: number) {
  if (
    event.event === "tell-start" ||
    event.event === "tell-end" ||
    event.event === "tell-prompt" ||
    event.event === "tell-drop" ||
    event.event === "tell-gap"
  )
    return;
  if (event.event === "exit") {
    latest.exit = { code: event.code, at: event.at, standing, launch: latest.launch?.launch ?? `exit-${index}` };
    if (latest.deliveryTurns && event.code === 0 && standing) latest.finishedAt ??= event.at;
    // A session that has exited asks nothing, even one whose prompt the person dismissed without a hook.
    latest.permissionPrompt = undefined;
  } else applyHook(latest, event, standing);
}

/** The state of a session that has neither concluded nor failed, before a permission request overlays it. */
function restingState(
  session: Launched,
  step: Step,
  held: boolean,
  endedAt: string | undefined,
  now: number,
): StepState {
  const { launch } = session;
  const unheard = launch?.prompted && !session.heard && !session.exit;
  if (unheard && now - Date.parse(launch.at) >= scaled(NOT_STARTED_AFTER_MS)) return { is: "not-started" };
  if (held) return { is: "held", delivered: endedAt !== undefined };
  if (endedAt !== undefined) return asksPerson(step) ? { is: "delivered", at: endedAt } : { is: "working" };
  if (!session.idle || session.background) return { is: "working" };
  return step.mode === "headless" ? { is: "stalled" } : { is: "waiting" };
}

function sessionEnd({ exit, finishedAt, idle }: Launched, step: Step) {
  // A session that quit before the person sent its delivery back has not delivered again.
  const quitAt = exit?.code === 0 && exit.standing ? exit.at : undefined;
  const endedAt = finishedAt ?? (step.mode !== "headless" ? quitAt : undefined);
  if (exit && exit.code !== 0 && (!finishedAt || (!idle && step.mode === "headless")))
    return { quitAt, endedAt, problem: `the session exited with status ${exit.code}` };
  if (quitAt !== undefined && endedAt === undefined)
    return { quitAt, endedAt, problem: "the session exited without delivering" };
  return { quitAt, endedAt };
}

/**
 * The step's state at `now` from its log and what the person said in the
 * record. An outstanding tell or fresh decision keeps the opening active.
 * A clean exit hands back an interactive step. An autonomous step requires
 * delivery, an idle or exited session, and no hold.
 */
export function deriveStepState(
  events: StepEvent[],
  step: Step,
  progress: StepProgress = {},
  now = Date.now(),
): Derived {
  const { answer, occurrence } = progress;
  const sentBack = answer?.outcome === "open" ? answer.at : undefined;
  const latest = readLaunches(events, occurrence, sentBack, progress.withdrawnDelivery?.eventCount);
  const withdrawn = !!latest.exit && latest.exit.launch === progress.withdrawnDelivery?.exitedLaunch;
  const derived = stateFromLaunch(latest, step, progress, now, withdrawn);
  const { launch } = latest;
  if (latest.exit?.code === 0 && (occurrence || launch?.launch))
    derived.cleanExit = {
      launch: latest.exit.launch,
      session: latest.observedSession,
      withdrawn,
    };
  if (latest.openingPrompt && !latest.exit && launch?.pane && launch.launch)
    derived.foreground = {
      pane: launch.pane,
      launch: launch.launch,
      activityAt: latest.foregroundActivityAt,
      ...(launch.directory && { directory: launch.directory }),
    };
  return derived;
}

function queuedExitProblem(
  latest: Launched,
  progress: StepProgress,
  withdrawn: boolean,
  problem?: string,
): StepState | undefined {
  if (!progress.queuedTell || !latest.exit) return;
  if (withdrawn) return;
  const resend = progress.resend;
  if (resend) {
    // Earlier records have only a timestamp. A tie cannot establish that the exit preceded the decision.
    const alreadyExited =
      resend.exitedLaunch === undefined ? latest.exit.at < resend.at : latest.launch?.launch === resend.exitedLaunch;
    if (alreadyExited) return;
  }
  return { is: "problem", problem: problem ?? "the session exited with a tell waiting to be submitted" };
}

function stateFromLaunch(
  latest: Launched,
  step: Step,
  progress: StepProgress,
  now: number,
  withdrawn: boolean,
): Derived {
  const { answer, heldAt } = progress;
  const { session } = latest;
  const { quitAt, endedAt, problem } = sessionEnd(latest, step);
  const held = step.mode === "headless" && heldAt !== undefined;
  const state = restingState(latest, step, held, endedAt, now);
  const waitingExit = queuedExitProblem(latest, progress, withdrawn, problem);
  if (waitingExit) return { state: waitingExit, session };
  const request = latest.permissionPrompt;
  const active: Derived = { state: request ? { is: "permission", request } : state, session };
  if (state.is === "delivered") active.awaitingConfirmation = true;
  if (progress.pendingTells) return active;
  const ready = !problem && endedAt !== undefined && !asksPerson(step) && (latest.idle || quitAt !== undefined);
  const waiting: Derived = ready ? { ...active, awaitingDecision: true } : active;
  if (progress.checkingAnswer) return waiting;
  if (progress.freshAnswer) return active;
  if (answer && answer.outcome !== "open") return { state, session, conclude: answer.outcome };
  if (problem) return { state: { is: "problem", problem }, session };
  if (ready && !held) return { state, session, conclude: "done" };
  return waiting;
}

const sameState = (a: StepState | undefined, b: StepState) => JSON.stringify(a) === JSON.stringify(b);

export interface Tracking {
  events: ReturnType<typeof eventReader>;
  name: string;
  step: Step;
  record: TaskRecord;
  sessionRunning: () => boolean;
  checkTell: ReturnType<typeof tellObservationMonitor>;
  /** Called with the step's state on every pass. */
  report: (state: StepState) => void;
}

export interface Tracked extends Derived {
  events: StepEvent[];
  recorded?: ReturnType<TaskRecord["step"]>;
  submitTell?: true;
}

/**
 * Tracks the step's state and session id until the runner needs to act on
 * a queued tell, conclusion, failure or resumption. A delivery waiting for
 * release or an answer needs no session.
 */
export async function trackStep({
  events,
  name,
  step,
  record,
  sessionRunning,
  checkTell,
  report,
}: Tracking): Promise<Tracked> {
  for (;;) {
    record.reload();
    const observed = events();
    record.reconcileTellEvents(name, observed);
    const recorded = record.step(name);
    const derived = deriveStepState(observed, step, recorded);
    if (derived.session && !recorded?.session?.id) record.recordSession(name, derived.session);
    if (!sameState(recorded?.state, derived.state)) record.recordState(name, derived.state, recorded);
    report(derived.state);
    const tracked = { ...derived, events: observed, recorded };
    const running = sessionRunning();
    const queued = recorded?.queuedTell && !recorded.activeAttempt;
    await checkTell(recorded, derived.foreground);
    if (queued && running) return { ...tracked, submitTell: true };
    const unattended =
      derived.state.is !== "delivered" &&
      !derived.awaitingDecision &&
      !recorded?.pendingTells &&
      !recorded?.freshAnswer &&
      !recorded?.checkingAnswer &&
      !running;
    if (queued || derived.conclude || derived.state.is === "problem" || unattended) return tracked;
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
  }
}
