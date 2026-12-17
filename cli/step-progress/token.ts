// What one read saw of an open step, handed back with the transition a caller
// makes after work it does outside the module and the lock. Each transition
// decides for itself what may have changed since.

import type { Runner } from "../record";
import type { LogRead, StepEvent } from "./log";
import { sameReviewEvidence } from "./reviews";
import { type StepWithTellProgress, type StoredStep, sameAnswer } from "./stored";

interface StepSnapshot {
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
  /** The reviews the step started, which its evidence check verifies. */
  reviews?: StepWithTellProgress["reviews"];
}

declare const opaque: unique symbol;

/** Opaque outside the module, in memory only: never written and never passed between processes. */
export type StepToken = { readonly [opaque]: true };

const snapshots = new WeakMap<StepToken, StepSnapshot>();

export function captureStepToken(
  step: string,
  current: StepWithTellProgress | undefined,
  runner: Runner | undefined,
  log: LogRead,
  exited?: StepSnapshot["exited"],
): StepToken {
  const token = Object.freeze({}) as StepToken;
  snapshots.set(token, {
    step,
    occurrence: current?.occurrence,
    answer: current?.answer,
    heldAt: current?.heldAt,
    lastTell: current?.lastTell,
    withdrawnCount: current?.withdrawnDelivery?.eventCount,
    runner: runner && { ...runner },
    log: { size: log.size, count: log.events.length },
    ...(exited && { exited }),
    ...(current?.reviews && { reviews: current.reviews }),
  });
  return token;
}

export function snapshotOf(token: StepToken): StepSnapshot {
  const snapshot = snapshots.get(token);
  if (!snapshot) throw new Error("a step token was not made by the step progress module");
  return snapshot;
}

export function logUnchanged(token: StepToken, log: LogRead) {
  return log.size === snapshotOf(token).log.size;
}

/**
 * A conclusion stands while the occurrence, answer, hold, last tell and the
 * reviews the evidence check verified are as read and the log has not grown,
 * and nothing outstanding holds the step open.
 */
export function canStillConclude(token: StepToken, current: StepWithTellProgress | undefined, log: LogRead) {
  const snapshot = snapshotOf(token);
  return (
    current?.status === "open" &&
    current.occurrence === snapshot.occurrence &&
    sameAnswer(current.answer, snapshot.answer) &&
    !current.pendingTells &&
    !current.freshAnswer &&
    !current.checkingAnswer &&
    current.lastTell === snapshot.lastTell &&
    current.heldAt === snapshot.heldAt &&
    sameReviewEvidence(current.reviews, snapshot.reviews) &&
    logUnchanged(token, log)
  );
}

/** The runner as read: the same pane, started at the same time, on the same step. */
export function sameRunner(token: StepToken, runner: Runner | undefined) {
  const read = snapshotOf(token).runner;
  return runner?.pane === read?.pane && runner?.since === read?.since && runner?.step === read?.step;
}

/** A cached state stands for the occurrence, hold and withdrawn delivery it was derived from. */
export function isStateCurrent(token: StepToken, step: StoredStep | undefined) {
  const snapshot = snapshotOf(token);
  return (
    step?.heldAt === snapshot.heldAt &&
    step?.occurrence === snapshot.occurrence &&
    step?.withdrawnDelivery?.eventCount === snapshot.withdrawnCount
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
export function eventsIfTargetUnchanged(token: StepToken, log: LogRead, target: TargetedLaunch, claiming: boolean) {
  const { size, count } = snapshotOf(token).log;
  if (log.size === size) return log.events;
  // A damaged line the parser skipped can grow the log without adding an event.
  if (log.events.length <= count) return undefined;
  return log.events.slice(count).some((event) => changesTellTarget(event, target, claiming)) ? undefined : log.events;
}
