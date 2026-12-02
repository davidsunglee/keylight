// What an open step's supervised session has done, worked out from its event
// log. The runner keeps no state of its own: a runner that replaces another
// reads the same log and reaches the same conclusion.

import { readEvents, type StepEvent } from "./events";
import type { StepState, TaskRecord } from "./record";
import type { Step } from "./settings";

const PASS_INTERVAL_MS = 250;

/** A wait in milliseconds, scaled by KEYLIGHT_WAIT_SCALE so tests can shorten every wait together. */
export function scaled(ms: number): number {
  return ms * Number(process.env.KEYLIGHT_WAIT_SCALE || 1);
}

export interface Derived {
  state: StepState;
  /** The session the latest launch reports as, once a line names it. */
  session?: string;
  /** An autonomous step whose session has finished: the runner concludes it. */
  conclude: boolean;
}

interface Launched {
  session?: string;
  /** Delivered, then its turn ended. */
  finished: boolean;
  exit?: number;
}

/**
 * What the latest launch's session did. A launch starts the session's turn
 * over, so what an earlier launch's session said is superseded. A line naming
 * another session is left out.
 */
function readLatestLaunch(events: StepEvent[]): Launched {
  const launched = events.slice(
    Math.max(
      0,
      events.findLastIndex(({ event }) => event === "launch"),
    ),
  );
  const session = launched.find((event) => event.session)?.session;
  const result: Launched = { session, finished: false };
  let delivered = false;
  for (const event of launched) {
    if (session && event.session && event.session !== session) continue;
    if (event.event === "delivery") delivered = true;
    if (event.event === "turn-end" && delivered) result.finished = true;
    if (event.event === "exit") result.exit = event.code;
  }
  return result;
}

/** The step's state from its log. A session that quit on its own has delivered; one that failed has a problem. */
export function deriveStepState(events: StepEvent[], step: Step): Derived {
  const { session, finished, exit } = readLatestLaunch(events);
  if (exit !== undefined && exit !== 0 && !finished) {
    return { state: { is: "problem", problem: `the session exited with status ${exit}` }, session, conclude: false };
  }
  const done = finished || exit === 0;
  const autonomous = step.mode === "headless";
  const state: StepState = done && !autonomous ? { is: "delivered" } : { is: "working" };
  return { state, session, conclude: done && autonomous };
}

const sameState = (a: StepState | undefined, b: StepState) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Follows the step's log until its autonomous session has finished or its
 * session has failed, keeping the step's state and session id in the record
 * current. An interactive step's delivery waits here for the person's answer.
 */
export async function trackStep(folder: string, name: string, step: Step, record: TaskRecord): Promise<Derived> {
  for (;;) {
    const derived = deriveStepState(readEvents(folder, name), step);
    const recorded = record.step(name);
    if (derived.session && !recorded?.session?.id) record.recordSession(name, derived.session);
    if (!sameState(recorded?.state, derived.state)) record.recordState(name, derived.state);
    if (derived.conclude || derived.state.is === "problem") return derived;
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
  }
}
