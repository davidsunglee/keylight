// What one read saw of an open step, handed back with the transition a caller
// makes after work it does outside the module and the lock. Each transition
// decides for itself what may have changed since.

import type { Runner } from "../record";
import type { LogRead, StepEvent } from "./log";
import { type StepWithTellProgress, type StoredStep, sameAnswer } from "./stored";

interface Seen {
  step: string;
  occurrence?: string;
  answer?: StoredStep["answer"];
  heldAt?: string;
  lastTell?: string;
  withdrawnCount?: number;
  runner?: Runner;
  /** The log's size, which says whether it has grown, and the events parsed from it, after which a suffix starts. */
  log: { size: number; count: number };
  /** For a tell to a session that exited: the launch whose delivery it withdraws, and the session it resumes. */
  exited?: { launch: string; session: string };
}

declare const opaque: unique symbol;

/** Opaque outside the module, in memory only: never written and never passed between processes. */
export type StepToken = { readonly [opaque]: true };

const seenBy = new WeakMap<StepToken, Seen>();

export function see(
  step: string,
  current: StepWithTellProgress | undefined,
  runner: Runner | undefined,
  log: LogRead,
  exited?: Seen["exited"],
): StepToken {
  const token = Object.freeze({}) as StepToken;
  seenBy.set(token, {
    step,
    occurrence: current?.occurrence,
    answer: current?.answer,
    heldAt: current?.heldAt,
    lastTell: current?.lastTell,
    withdrawnCount: current?.withdrawnDelivery?.eventCount,
    runner: runner && { ...runner },
    log: { size: log.size, count: log.events.length },
    ...(exited && { exited }),
  });
  return token;
}

export function seenIn(token: StepToken): Seen {
  const seen = seenBy.get(token);
  if (!seen) throw new Error("a step token was not made by the step progress module");
  return seen;
}

export function logUnchanged(token: StepToken, log: LogRead) {
  return log.size === seenIn(token).log.size;
}

/**
 * A conclusion stands while the occurrence, answer, hold and last tell are as
 * read and the log has not grown, and nothing outstanding holds the step open.
 */
export function stillConcludes(token: StepToken, current: StepWithTellProgress | undefined, log: LogRead) {
  const seen = seenIn(token);
  return (
    current?.status === "open" &&
    current.occurrence === seen.occurrence &&
    sameAnswer(current.answer, seen.answer) &&
    !current.pendingTells &&
    !current.freshAnswer &&
    !current.checkingAnswer &&
    current.lastTell === seen.lastTell &&
    current.heldAt === seen.heldAt &&
    logUnchanged(token, log)
  );
}

/** The runner as read: the same pane, started at the same time, on the same step. */
export function sameRunner(token: StepToken, runner: Runner | undefined) {
  const seen = seenIn(token).runner;
  return runner?.pane === seen?.pane && runner?.since === seen?.since && runner?.step === seen?.step;
}

/** A cached state stands for the occurrence, hold and withdrawn delivery it was derived from. */
export function stateStillDerived(token: StepToken, step: StoredStep | undefined) {
  const seen = seenIn(token);
  return (
    step?.heldAt === seen.heldAt &&
    step?.occurrence === seen.occurrence &&
    step?.withdrawnDelivery?.eventCount === seen.withdrawnCount
  );
}

interface TargetedLaunch {
  occurrence: string;
  launch: string;
  session: string;
}

function changesTellTarget(event: StepEvent, target: TargetedLaunch, claiming: boolean) {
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

/**
 * The log's events, while nothing logged since the read changes where a tell
 * goes. Accepting a tell for a live session tolerates a prompt from that same
 * session; claiming its submission does not.
 */
export function eventsSparingTarget(token: StepToken, log: LogRead, target: TargetedLaunch, claiming: boolean) {
  const { size, count } = seenIn(token).log;
  if (log.size === size) return log.events;
  // A damaged line the parser skipped can grow the log without adding an event.
  if (log.events.length <= count) return undefined;
  return log.events.slice(count).some((event) => changesTellTarget(event, target, claiming)) ? undefined : log.events;
}
