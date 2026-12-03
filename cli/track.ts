// What an open step's supervised session has done, worked out from its event
// log. The runner keeps no state of its own: a runner that replaces another
// reads the same log and reaches the same conclusion.

import { eventReader, type StepEvent } from "./events";
import type { PersonsWord, StepState, TaskRecord } from "./record";
import { asksPerson, type Step } from "./settings";

/** How often the runner and `keylight task wait` look again. */
export const PASS_INTERVAL_MS = 250;
/** How long after its launch a session that has sent no hook counts as not started. */
const NOT_STARTED_AFTER_MS = 15_000;
/** How long a permission request stands before it counts as asking the person; an automatic review clears sooner. */
const PERMISSION_REPORTED_AFTER_MS = 5_000;

/** A wait in milliseconds, scaled by KEYLIGHT_WAIT_SCALE so tests can shorten every wait together. */
export function scaled(ms: number): number {
  return ms * Number(process.env.KEYLIGHT_WAIT_SCALE || 1);
}

export interface Derived {
  state: StepState;
  /** The session the latest launch reports as, once a line names it. */
  session?: string;
  /** How the runner concludes the step now: on its finished session, or on the person's word. */
  conclude?: "done" | "done-stop";
}

/** What the latest launch's session has done. */
interface Launched {
  /** When the runner launched it, and whether with a message, which its first prompt is. */
  launch?: { at: string; prompted: boolean };
  session?: string;
  /** Whether any hook has reported from it. */
  heard: boolean;
  /** The runner's own message is yet to reach it. */
  awaitingOwn: boolean;
  delivered: boolean;
  /** When it first finished: delivered, then its turn ended. */
  finishedAt?: string;
  /** Its turn has ended and nothing has happened since. */
  idle: boolean;
  /** The background work its last turn end listed. */
  background: number;
  /** How it exited, and whether that was after the person last sent its delivery back. */
  exit?: { code: number; at: string; standing: boolean };
  /** Permission requests their agent has not yet moved past, by agent and request. */
  pending: Map<string, PendingRequest>;
}

interface PendingRequest {
  /** The sub-agent that asked, or "" for the session's main agent. */
  agent: string;
  request: string;
  /** When each identical request appeared, oldest first. */
  times: string[];
}

function launched(launch?: { at: string; prompted: boolean }): Launched {
  const prompted = launch?.prompted ?? false;
  return {
    launch,
    heard: false,
    awaitingOwn: prompted,
    delivered: false,
    idle: false,
    background: 0,
    pending: new Map(),
  };
}

/**
 * A permission request stands until its agent finishes the tool call it asked
 * for, which clears that request alone, or finishes a call with no request
 * standing, which shows the agent has moved past all its requests. That clears a
 * denied request, and one whose call never reports finishing, such as a server
 * Codex leaves running.
 */
function trackRequest(pending: Launched["pending"], event: Extract<StepEvent, { request: string }>) {
  const agent = event.agent ?? "";
  const key = `${agent} ${event.request}`;
  const asked = pending.get(key);
  if (event.event === "permission") {
    pending.set(key, { agent, request: event.request, times: [...(asked?.times ?? []), event.at] });
  } else if (asked) {
    asked.times.shift();
    if (!asked.times.length) pending.delete(key);
  } else {
    for (const [other, { agent: asker }] of pending) if (asker === agent) pending.delete(other);
  }
}

function endTurn(session: Launched, event: Extract<StepEvent, { event: "turn-end" }>) {
  session.background = event.background ?? 0;
  if (session.delivered) session.finishedAt ??= event.at;
  // Once the main agent's turn ends, only a sub-agent still running can be waiting on a request.
  const running = new Set(event.agents);
  for (const [key, { agent }] of session.pending) if (!running.has(agent)) session.pending.delete(key);
}

/** Applies a hook's event to the session. Returns when the person typed it, for a prompt they typed. */
function applyHook(session: Launched, event: StepEvent, standing: boolean): string | undefined {
  session.heard = true;
  session.idle = event.event === "turn-end";
  if (event.event === "prompt") {
    if (session.awaitingOwn) session.awaitingOwn = false;
    // A prompt logged without saying who wrote it is counted as the person's.
    else if (event.by !== "harness") {
      // Interrupting a permission prompt fires no hook, so the person's next prompt is the first sign it was answered.
      session.pending.clear();
      return event.at;
    }
  } else if (event.event === "delivery") session.delivered ||= standing;
  else if (event.event === "turn-end") endTurn(session, event);
  else if (event.event === "permission" || event.event === "tool-end") trackRequest(session.pending, event);
  return undefined;
}

/**
 * What the latest launch's session did, and when the person last typed into
 * the step's session in any launch. A launch starts the session's turn over,
 * so what an earlier launch's session said is superseded; a hold is not. A
 * line naming another session is left out, and so is a delivery the person
 * sent back at `sentBack`.
 */
function readLaunches(events: StepEvent[], sentBack: string | undefined) {
  let latest = launched();
  let typedAt: string | undefined;
  for (const event of events) {
    if (event.event === "launch") {
      latest = launched({ at: event.at, prompted: event.prompted });
      latest.session = event.session;
      continue;
    }
    latest.session ??= event.session;
    if (latest.session && event.session && event.session !== latest.session) continue;
    const standing = sentBack === undefined || event.at > sentBack;
    if (event.event === "exit") {
      latest.exit = { code: event.code, at: event.at, standing };
      // A session that has exited asks nothing, even one whose prompt the person dismissed without a hook.
      latest.pending.clear();
    } else typedAt = applyHook(latest, event, standing) ?? typedAt;
  }
  return { latest, typedAt };
}

/** The oldest permission request that has stood long enough to be asking the person, if any. */
function standingRequest(pending: Launched["pending"], now: number): string | undefined {
  let oldest: { at: string; request: string } | undefined;
  for (const { request, times } of pending.values()) {
    if (!oldest || times[0]! < oldest.at) oldest = { at: times[0]!, request };
  }
  return oldest && now - Date.parse(oldest.at) >= scaled(PERMISSION_REPORTED_AFTER_MS) ? oldest.request : undefined;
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

/**
 * The step's state at `now` from its log and what the person said in the
 * record. An affirmative answer concludes the step whatever its session did.
 * Otherwise a session that quit on its own has delivered, and one that failed
 * has a problem. A step that asks for the person's answer waits for it once
 * delivered. An autonomous step the person typed into since they last handed
 * it back is held: it concludes once they hand it back again or quit its
 * session. One that is not held concludes once its delivered session is idle.
 */
export function deriveStepState(events: StepEvent[], step: Step, word: PersonsWord = {}, now = Date.now()): Derived {
  const { answer, releasedAt = "" } = word;
  const sentBack = answer?.outcome === "open" ? answer.at : undefined;
  const { latest, typedAt } = readLaunches(events, sentBack);
  const { session, finishedAt, exit } = latest;
  // A session that quit before the person sent its delivery back has not delivered again.
  const quitAt = exit?.code === 0 && exit.standing ? exit.at : undefined;
  const endedAt = finishedAt ?? quitAt;
  const held = step.mode === "headless" && quitAt === undefined && typedAt !== undefined && typedAt > releasedAt;
  const state = restingState(latest, step, held, endedAt, now);
  if (answer && answer.outcome !== "open") return { state, session, conclude: answer.outcome };
  if (exit && exit.code !== 0 && !finishedAt) {
    return { state: { is: "problem", problem: `the session exited with status ${exit.code}` }, session };
  }
  const concludes = endedAt !== undefined && !asksPerson(step) && !held && (latest.idle || quitAt !== undefined);
  if (concludes) return { state, session, conclude: "done" };
  const request = standingRequest(latest.pending, now);
  return { state: request ? { is: "permission", request } : state, session };
}

const sameState = (a: StepState | undefined, b: StepState) => JSON.stringify(a) === JSON.stringify(b);

export interface Tracking {
  folder: string;
  name: string;
  step: Step;
  record: TaskRecord;
  sessionRunning: () => boolean;
  /** Called with the step's state on every pass. */
  report: (state: StepState) => void;
}

/**
 * Follows the step's log and what the person says in the record until the
 * step concludes, its session has failed, or the step needs a session while
 * none runs, as when the person sent back the delivery of a session they had
 * quit. A delivery waiting for the person's answer needs none. Keeps the
 * step's state and session id in the record current.
 */
export async function trackStep({ folder, name, step, record, sessionRunning, report }: Tracking): Promise<Derived> {
  const events = eventReader(folder, name);
  for (;;) {
    record.reload();
    const recorded = record.step(name);
    const derived = deriveStepState(events(), step, recorded);
    if (derived.session && !recorded?.session?.id) record.recordSession(name, derived.session);
    if (!sameState(recorded?.state, derived.state)) record.recordState(name, derived.state);
    report(derived.state);
    const unattended = derived.state.is !== "delivered" && !sessionRunning();
    if (derived.conclude || derived.state.is === "problem" || unattended) return derived;
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
  }
}
