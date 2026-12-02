// What an open step's supervised session has done, worked out from its event
// log. The runner keeps no state of its own: a runner that replaces another
// reads the same log and reaches the same conclusion.

import { readEvents, type StepEvent } from "./events";
import type { StepAnswer, StepState, TaskRecord } from "./record";
import { asksPerson, type Step } from "./settings";

/** How often the runner and `keylight task wait` look again. */
export const PASS_INTERVAL_MS = 250;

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

interface Launched {
  session?: string;
  /** When it last finished: the end of the turn its latest delivery was made in. */
  finishedAt?: string;
  /** How it exited, and whether that was after the person last sent its delivery back. */
  exit?: { code: number; at: string; standing: boolean };
}

/**
 * What the latest launch's session did. A launch starts the session's turn
 * over, so what an earlier launch's session said is superseded. A line naming
 * another session is left out, and so is a delivery the person sent back at
 * `sentBack`.
 */
function readLatestLaunch(events: StepEvent[], sentBack: string | undefined): Launched {
  const launched = events.slice(
    Math.max(
      0,
      events.findLastIndex(({ event }) => event === "launch"),
    ),
  );
  const session = launched.find((event) => event.session)?.session;
  const result: Launched = { session };
  let delivering = false;
  for (const event of launched) {
    if (session && event.session && event.session !== session) continue;
    const standing = sentBack === undefined || event.at > sentBack;
    if (event.event === "delivery" && standing) delivering = true;
    if (event.event === "turn-end" && delivering) {
      result.finishedAt = event.at;
      delivering = false;
    }
    if (event.event === "exit") result.exit = { code: event.code, at: event.at, standing };
  }
  return result;
}

/**
 * The step's state from its log and the person's answer. An affirmative
 * answer concludes the step whatever its session did. Otherwise a session
 * that quit on its own has delivered, and one that failed has a problem. A
 * step that asks for the person's answer waits for it once delivered.
 */
export function deriveStepState(events: StepEvent[], step: Step, answer?: StepAnswer): Derived {
  const sentBack = answer?.outcome === "open" ? answer.at : undefined;
  const { session, finishedAt, exit } = readLatestLaunch(events, sentBack);
  // A session that quit before the person sent its delivery back has not delivered again.
  const quitAt = exit?.code === 0 && exit.standing ? exit.at : undefined;
  const endedAt = finishedAt ?? quitAt;
  const ended = endedAt !== undefined;
  const asks = asksPerson(step);
  const state: StepState = endedAt !== undefined && asks ? { is: "delivered", at: endedAt } : { is: "working" };
  if (answer && answer.outcome !== "open") return { state, session, conclude: answer.outcome };
  if (exit && exit.code !== 0 && !finishedAt) {
    return { state: { is: "problem", problem: `the session exited with status ${exit.code}` }, session };
  }
  return { state, session, ...(ended && !asks && { conclude: "done" as const }) };
}

const sameState = (a: StepState | undefined, b: StepState) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Follows the step's log and the person's answers in the record until the
 * step concludes, its session has failed, or the step needs a session while
 * none runs, as when the person sent back the delivery of a session they had
 * quit. Keeps the step's state and session id in the record current.
 */
export async function trackStep(
  folder: string,
  name: string,
  step: Step,
  record: TaskRecord,
  sessionRunning: () => boolean,
): Promise<Derived> {
  for (;;) {
    record.reload();
    const recorded = record.step(name);
    const derived = deriveStepState(readEvents(folder, name), step, recorded?.answer);
    if (derived.session && !recorded?.session?.id) record.recordSession(name, derived.session);
    if (!sameState(recorded?.state, derived.state)) record.recordState(name, derived.state);
    const unattended = derived.state.is === "working" && !sessionRunning();
    if (derived.conclude || derived.state.is === "problem" || unattended) return derived;
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
  }
}
