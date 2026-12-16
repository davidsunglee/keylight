// What an open step's supervised session has done, worked out from its event
// log, the step's entry in the task record and the time. The runner keeps no
// state of its own, so a runner that replaces another picks up from the same log
// and record.

import { asksPerson, type Step } from "../settings";
import { abortedTurn, type StepEvent, turnKey } from "./log";
import type { StepProgress, StepState, WithdrawnDelivery } from "./stored";

/** How long after its launch a session that has sent no hook counts as not started. */
export const NOT_STARTED_AFTER_MS = 15_000;

/** A wait in milliseconds, scaled by KEYLIGHT_WAIT_SCALE so tests can shorten every wait together. */
export function scaled(ms: number): number {
  return ms * Number(process.env.KEYLIGHT_WAIT_SCALE || 1);
}

export interface StepDerivation {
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
  deliveryTurns: Map<string | undefined, string | undefined>;
  steeredTurns: Set<string>;
  /** A finished delivery that stood when this conversation resumed. */
  resumedDeliveryAt?: string;
  /** A tell withdrew the occurrence's latest delivery, which the person had not sent back. */
  deliveryWithdrawn?: boolean;
  /** Its turn has ended and nothing has happened since. */
  idle: boolean;
  /** The background work its last turn end listed. */
  background: number;
  /** How it exited, and whether that was after the person last sent its delivery back. */
  exit?: { code: number; at: string; standing: boolean; launch: string };
  permissionPrompt?: string;
}

function launched(launch?: Launched["launch"], steering: StepProgress["steeredTurns"] = []): Launched {
  const prompted = launch?.prompted ?? false;
  return {
    launch,
    heard: false,
    awaitingOwn: prompted,
    idle: false,
    background: 0,
    deliveryTurns: new Map(),
    steeredTurns: new Set(steering.filter((attempt) => attempt.launch === launch?.launch).map(({ turn }) => turn)),
  };
}

/** A steered Claude turn must finish by its prompt ID. Ordinary Claude Stops can be anonymous. */
function deliveryTurn(session: Launched, { promptId, turn }: Extract<StepEvent, { event: "prompt" | "turn-end" }>) {
  return promptId && session.steeredTurns.has(promptId) ? promptId : turn;
}

function endTurn(session: Launched, event: Extract<StepEvent, { event: "turn-end" }>) {
  const turn = deliveryTurn(session, event);
  if (session.deliveryTurns.has(turn) && !session.deliveryTurns.get(turn)) session.deliveryTurns.set(turn, event.at);
  if (session.foregroundTurn !== turn) return;
  rest(session);
  session.background = event.background ?? 0;
}

function rest(session: Launched) {
  session.idle = true;
  session.foregroundActivityAt = undefined;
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
    session.foregroundTurn = deliveryTurn(session, event);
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
    const turn = session.foregroundTurn;
    if (standing) session.deliveryTurns.set(turn, session.deliveryTurns.get(turn));
    session.permissionPrompt = undefined;
  } else if (event.event === "permission-prompt") session.permissionPrompt = event.id;
  else if (event.event === "tool-end") session.permissionPrompt = undefined;
}

function nextLaunch(
  event: Extract<StepEvent, { event: "launch" }>,
  previous: Launched,
  steering: StepProgress["steeredTurns"],
): Launched {
  const session = launched(event, steering);
  session.firstInOccurrence = !!event.occurrence && !previous.launch;
  session.session = event.session;
  if (event.resumed && event.session === previous.session) session.resumedDeliveryAt = finishedDelivery(previous);
  return session;
}

/** Whether `event` came from the latest launch and its conversation, which it names when it is the first to. */
function fromLaunch(latest: Launched, event: StepEvent, occurrence: string | undefined) {
  if (occurrence && !latest.launch) return false;
  if (event.launch && event.launch !== latest.launch?.launch) return false;
  latest.session ??= event.session;
  return !(latest.session && event.session && event.session !== latest.session);
}

function readLaunches(
  events: StepEvent[],
  occurrence: string | undefined,
  sentBack: string | undefined,
  withdrawal: WithdrawnDelivery | undefined,
  steering?: StepProgress["steeredTurns"],
) {
  let latest = launched();
  let lastDelivery: { index: number; at: string } | undefined;
  const withdrawn = withdrawal?.eventCount ?? 0;
  const after = (bound: string | undefined, at: string) => bound === undefined || at > bound;
  const standing = (index: number, at: string) => index >= withdrawn && after(sentBack, at);
  for (const [index, event] of events.entries()) {
    if (event.occurrence !== occurrence) continue;
    if (event.event === "launch") {
      latest = nextLaunch(event, latest, steering);
      continue;
    }
    if (!fromLaunch(latest, event, occurrence)) continue;
    if (event.event === "delivery") lastDelivery = { index, at: event.at };
    applyObservation(latest, event, standing(index, event.at), index);
  }
  latest.deliveryWithdrawn =
    !!lastDelivery && lastDelivery.index < withdrawn && after(withdrawal?.sentBackAt, lastDelivery.at);
  return latest;
}

function applyObservation(latest: Launched, event: StepEvent, standing: boolean, index: number) {
  if (event.event === "tell-end") {
    const turn = turnKey(event);
    if (abortedTurn(event) && turn && latest.steeredTurns.has(turn)) {
      latest.deliveryTurns.delete(turn);
      if (latest.foregroundTurn === turn) rest(latest);
    }
    return;
  }
  if (
    event.event === "tell-start" ||
    event.event === "tell-prompt" ||
    event.event === "tell-drop" ||
    event.event === "tell-gap" ||
    event.event === "tell-continue"
  )
    return;
  if (event.event === "exit") {
    latest.exit = { code: event.code, at: event.at, standing, launch: latest.launch?.launch ?? `exit-${index}` };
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
  confirmation: boolean,
  now: number,
): StepState {
  const { launch } = session;
  const unheard = launch?.prompted && !session.heard && !session.exit;
  if (unheard && now - Date.parse(launch.at) >= scaled(NOT_STARTED_AFTER_MS)) return { is: "not-started" };
  if (held) return { is: "held", delivered: endedAt !== undefined };
  if (endedAt !== undefined) return confirmation ? { is: "delivered", at: endedAt } : { is: "working" };
  if (!session.idle || session.background) return { is: "working" };
  return step.mode === "headless" ? { is: "stalled" } : { is: "waiting" };
}

/** A clean exit can finish a delivery made outside a steered turn. */
function finishedDelivery(session: Launched) {
  let at = session.resumedDeliveryAt;
  for (const finished of session.deliveryTurns.values()) {
    if (finished && (!at || finished < at)) at = finished;
  }
  if (at) return at;
  const { exit } = session;
  if (exit?.code !== 0 || !exit.standing) return undefined;
  for (const turn of session.deliveryTurns.keys()) {
    if (!turn || !session.steeredTurns.has(turn)) return exit.at;
  }
}

function sessionEnd(session: Launched, step: Step, steered: boolean) {
  const { exit, idle } = session;
  const finishedAt = finishedDelivery(session);
  // A session that quit before the person sent its delivery back has not delivered again.
  const quitAt = exit?.code === 0 && exit.standing ? exit.at : undefined;
  const endedAt = finishedAt ?? (step.mode !== "headless" ? quitAt : undefined);
  // After steering, or a tell that withdrew its delivery, a quit cannot stand in for the delivery the step still needs.
  const unfinished = steered || !!session.deliveryWithdrawn;
  const confirmation = asksPerson(step) || Boolean(endedAt && !finishedAt && unfinished);
  if (exit && exit.code !== 0 && (!finishedAt || (!idle && step.mode === "headless")))
    return { quitAt, endedAt, confirmation, problem: `the session exited with status ${exit.code}` };
  if (quitAt !== undefined && endedAt === undefined)
    return { quitAt, endedAt, confirmation, problem: "the session exited without delivering" };
  return { quitAt, endedAt, confirmation };
}

/**
 * The step's state at `now` from its log and what the person said in the
 * record. An outstanding tell or fresh decision keeps the occurrence active.
 * A clean exit hands back an interactive step. An autonomous step requires
 * delivery, an idle or exited session, and no hold.
 */
export function deriveStepState(
  events: StepEvent[],
  step: Step,
  progress: StepProgress = {},
  now = Date.now(),
): StepDerivation {
  const { answer, occurrence } = progress;
  const sentBack = answer?.outcome === "open" ? answer.at : undefined;
  const latest = readLaunches(events, occurrence, sentBack, progress.withdrawnDelivery, progress.steeredTurns);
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
): StepDerivation {
  const { answer, heldAt } = progress;
  const { session } = latest;
  const { quitAt, endedAt, confirmation, problem } = sessionEnd(latest, step, !!progress.steeredTurns?.length);
  const held = step.mode === "headless" && heldAt !== undefined;
  const state = restingState(latest, step, held, endedAt, confirmation, now);
  const waitingExit = queuedExitProblem(latest, progress, withdrawn, problem);
  if (waitingExit) return { state: waitingExit, session };
  const request = latest.permissionPrompt;
  const active: StepDerivation = { state: request ? { is: "permission", request } : state, session };
  if (state.is === "delivered") active.awaitingConfirmation = true;
  if (progress.pendingTells) return active;
  const ready = !problem && endedAt !== undefined && !confirmation && (latest.idle || quitAt !== undefined);
  const waiting: StepDerivation = ready ? { ...active, awaitingDecision: true } : active;
  if (progress.checkingAnswer) return waiting;
  if (progress.freshAnswer) return active;
  if (answer && answer.outcome !== "open") return { state, session, conclude: answer.outcome };
  if (problem) return { state: { is: "problem", problem }, session };
  if (ready && !held) return { state, session, conclude: "done" };
  return waiting;
}
