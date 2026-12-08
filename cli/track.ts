// The runner's tracking pass over an open step's supervised session. The runner
// keeps no state of its own: a runner that replaces another reads the same event
// log and task record and reaches the same conclusion.

import type { tellObservationMonitor } from "./hooks";
import type { StepState, TaskRecord } from "./record";
import type { Step } from "./settings";
import { type Derived, deriveStepState, type eventReader, type StepEvent, scaled } from "./step-progress";

/** How often the runner and `keylight task wait` look again. */
export const PASS_INTERVAL_MS = 250;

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
