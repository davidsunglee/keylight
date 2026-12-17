// A step's transitions from open to done: opening it, recording its session
// and state, the person's answer, a hold and its release, delivery and the
// conclusion, each in one locked change, with the evidence check between two
// of them where it runs. ADRs 0004 and 0010.

import { TaskError } from "../errors";
import type { RecordedRun } from "../record";
import type { StepContext } from "./context";
import { deriveStepState } from "./derive";
import { appendObservation } from "./log";
import { sameReviewEvidence } from "./reviews";
import {
  type AnswerOutcome,
  concluded,
  now,
  type StepSession,
  type StepState,
  type StepWithTellProgress,
  type StoredProgress,
  type StoredStep,
  sameAnswer,
  stepIn,
  targetedStep,
} from "./stored";
import { deliveryObstacle, reconcileAttempts } from "./tells";
import { canStillConclude, captureStepToken, isStateCurrent, type StepToken, sameRunner, snapshotOf } from "./token";

export interface OpenOptions {
  /** Continue the open step: keep its occurrence, answer and hold, even in a different session. */
  continuing?: boolean;
  /** The notes the session carries, which it takes. */
  taken?: string[];
  /** The runner's pane, which moves onto the step. */
  pane?: string;
  sessionMode?: StoredStep["sessionMode"];
}

/**
 * Opens the step in a session and returns its occurrence: a fresh one unless
 * this continues the open step. A note kept since the session was prepared
 * waits for the step's next one.
 */
export function open(
  ctx: StepContext,
  session: StepSession,
  { continuing = false, taken = [], pane, sessionMode }: OpenOptions = {},
): string | undefined {
  const { name } = ctx;
  return ctx.change((stored, run) => {
    const previous = stored.steps[name];
    if (
      continuing &&
      previous?.session &&
      (previous.session.harness !== session.harness || previous.session.id !== session.id) &&
      stepIn(stored, name)?.outstanding
    )
      throw new TaskError(
        `Resume ${name} with its recorded ${previous.session.harness} conversation to deliver its outstanding tells.`,
      );
    const kept = continuing && previous?.status === "open" ? previous : undefined;
    const occurrence = kept ? kept.occurrence : crypto.randomUUID();
    stored.steps[name] = {
      status: "open",
      changedAt: now(),
      session,
      occurrence,
      sessionMode: kept?.sessionMode ?? sessionMode,
      answer: kept?.answer,
      heldAt: kept?.heldAt,
      freshAnswer: kept?.freshAnswer,
      withdrawnDelivery: kept?.withdrawnDelivery,
      checkingAnswer: kept?.checkingAnswer,
      state: kept?.state,
      problemAt: kept?.problemAt,
    };
    run.stepOpened(name, occurrence, { pane, taken, newSession: previous?.session?.id !== session.id });
    return occurrence;
  });
}

/** The id of the session `open` started, once its harness reports it, while `occurrence` is still open. */
export function recordSession(ctx: StepContext, id: string, occurrence: string | undefined) {
  ctx.change((stored) => {
    const step = stored.steps[ctx.name];
    if (step?.status !== "open" || step.occurrence !== occurrence) return false;
    stored.steps[ctx.name] = { ...step, changedAt: now(), ...(step.session && { session: { ...step.session, id } }) };
  });
}

function writeState(stored: StoredProgress, name: string, state: StepState, since: string | undefined) {
  const step = stored.steps[name];
  const problemAt = state.is === "problem" ? (since ?? step?.problemAt ?? now()) : undefined;
  stored.steps[name] = { status: "open", changedAt: now(), ...step, state, problemAt };
}

/** Caches the open step's state, and says whether it was open. */
export function recordState(ctx: StepContext, state: StepState): boolean {
  return ctx.change((stored, run) => {
    if (stored.steps[ctx.name]?.status !== "open") return false;
    writeState(stored, ctx.name, state, run.runner?.since);
    return true;
  });
}

/** Caches a derived state unless the occurrence, hold or withdrawn delivery it came from has changed. */
export function recordDerivedState(ctx: StepContext, state: StepState, token: StepToken) {
  ctx.change((stored, run) => {
    if (!isStateCurrent(token, stored.steps[ctx.name])) return false;
    writeState(stored, ctx.name, state, run.runner?.since);
  });
}

/** The step as the record now holds it, while `occurrence` is still its open one. */
function stillOpen(ctx: StepContext, occurrence: string | undefined) {
  ctx.record.reload();
  const current = ctx.current();
  return current?.status === "open" && current.occurrence === occurrence ? current : undefined;
}

/**
 * The evidence check for a manual run's `occurrence`, before the person is
 * asked. Finish with the token it returns.
 */
export function checkEvidence(
  ctx: StepContext,
  occurrence: string | undefined,
): { problem: string } | { token: StepToken } {
  const current = stillOpen(ctx, occurrence);
  if (!current) return { problem: "it changed while its session ran" };
  const token = captureStepToken(ctx.name, current, ctx.record.runner, ctx.log());
  const problem = ctx.missingEvidence(ctx.opened(current), current.reviews);
  if (!problem) return { token };
  return stillOpen(ctx, occurrence) ? { problem } : { problem: "it changed while its evidence was checked" };
}

function concludeIfCurrent(ctx: StepContext, token: StepToken, problem: string | null) {
  let outcome: "done" | "done-stop" | { problem: string } | undefined;
  ctx.change((stored) => {
    const current = stepIn(stored, ctx.name);
    if (!canStillConclude(token, current, ctx.log())) return false;
    if (problem) {
      outcome = { problem };
      return false;
    }
    outcome = current?.answer?.outcome === "done-stop" ? "done-stop" : "done";
    stored.steps[ctx.name] = concluded(current);
  });
  return outcome;
}

/** Finishes the step unless it moved on since the evidence check that gave the token. */
export function finish(ctx: StepContext, token: StepToken): boolean {
  return concludeIfCurrent(ctx, token, null) !== undefined;
}

/**
 * The runner's conclusion: the evidence check, then the finish. Undefined
 * when the step moved on meanwhile, for the runner to track it again; a
 * problem is reported only while the conclusion still stands.
 */
export function conclude(ctx: StepContext, token: StepToken) {
  const problem = ctx.missingEvidence(ctx.opened(ctx.current()), snapshotOf(token).reviews);
  return concludeIfCurrent(ctx, token, problem);
}

/** The first locked section of an affirmative answer, which claims the evidence check for this process. */
function claimAnswer(ctx: StepContext, outcome: AnswerOutcome, occurrence: string | undefined) {
  const { name } = ctx;
  let seen: { step: StepWithTellProgress; size: number; lastTell?: string } | undefined;
  let deferred = false;
  ctx.change((stored) => {
    const log = ctx.log();
    reconcileAttempts(stored.tellAttempts, name, log.events);
    const observed = targetedStep(stored, name, occurrence);
    const step = stored.steps[name]!;
    if (outcome === "open") {
      step.answer = { outcome, at: now() };
      if (!observed.pendingTells) step.freshAnswer = undefined;
      step.checkingAnswer = undefined;
    } else if (observed.pendingTells) {
      step.freshAnswer = true;
      step.answer = undefined;
      deferred = true;
    } else {
      if (observed.checkingAnswer) throw new TaskError(`${name} already has an answer checking its evidence.`);
      step.checkingAnswer = process.pid;
      seen = { step: { ...observed }, size: log.size, lastTell: observed.lastTell };
    }
  });
  return { seen, deferred };
}

/**
 * Records the person's answer. A completion answer requires the step's
 * evidence, checked between two locked sections; an outstanding tell defers it
 * for a fresh answer after the tell's turn. The runner's next pass concludes.
 */
export function answer(ctx: StepContext, outcome: AnswerOutcome): { deferred: boolean } {
  const { name } = ctx;
  const occurrence = ctx.current()?.occurrence;
  const { seen, deferred } = claimAnswer(ctx, outcome, occurrence);
  if (!seen) return { deferred };
  let fresh = false;
  try {
    const problem = ctx.missingEvidence(ctx.configured().step, seen.step.reviews);
    ctx.change((stored) => {
      const current = targetedStep(stored, name, occurrence);
      if (current.checkingAnswer !== process.pid || !sameAnswer(current.answer, seen.step.answer))
        throw new TaskError(`${name} already has a newer answer.`);
      const step = stored.steps[name]!;
      if (current.lastTell !== seen.lastTell) {
        step.freshAnswer = true;
        step.answer = undefined;
        fresh = true;
      } else {
        if (
          current.heldAt !== seen.step.heldAt ||
          ctx.log().size !== seen.size ||
          !sameReviewEvidence(current.reviews, seen.step.reviews)
        )
          throw new TaskError(`${name} changed while checking its evidence. Answer again for its current state.`);
        if (problem) throw new TaskError(`${name} is not finished: ${problem}.`);
        step.answer = { outcome, at: now() };
        step.freshAnswer = undefined;
      }
      step.checkingAnswer = undefined;
    });
  } catch (error) {
    ctx.change((stored) => {
      const step = stored.steps[name];
      if (step?.checkingAnswer !== process.pid) return false;
      step.checkingAnswer = undefined;
    });
    throw error;
  }
  return { deferred: fresh };
}

/** What a hold binds to: the open occurrence and its runner, whose pane the caller asks Rex about. */
export function holdTarget(ctx: StepContext): { token: StepToken; pane?: string } {
  ctx.record.reload();
  const runner = ctx.record.runner;
  const token = captureStepToken(ctx.name, ctx.current(), runner, ctx.log());
  return { token, ...(runner?.pane && runner.step === ctx.name && { pane: runner.pane }) };
}

/** Sets or clears the hold on the targeted occurrence of a headless step and records the state that results. */
function changeHold(ctx: StepContext, occurrence: string | undefined, held: (run: RecordedRun) => boolean) {
  const { name } = ctx;
  return ctx.change((stored, run) => {
    const step = stored.steps[name];
    if (step?.status !== "open" || step.occurrence !== occurrence)
      throw new TaskError(`${name} is no longer the targeted open step.`);
    const active = ctx.opened(step);
    if (active.mode !== "headless") throw new TaskError(`${name} is interactive.`);
    const hold = held(run);
    if (Boolean(step.heldAt) === hold) return false;
    step.heldAt = hold ? now() : undefined;
    const { events } = ctx.log();
    reconcileAttempts(stored.tellAttempts, name, events);
    step.state = deriveStepState(events, active, stepIn(stored, name)).state;
    return true;
  });
}

/**
 * Holds the step for the runner read with `token`, whose pane Rex found
 * `alive`. Refused once the occurrence or its runner has changed.
 */
export function hold(ctx: StepContext, token: StepToken, alive: boolean): boolean {
  const { name } = ctx;
  return changeHold(ctx, snapshotOf(token).occurrence, (run) => {
    if (!alive || !sameRunner(token, run.runner) || run.runner?.step !== name || run.openSupervisedStep() !== name)
      throw new TaskError(`${name} has no live supervised runner.`);
    return true;
  });
}

/** Releases the hold on the occurrence this process read. */
export function release(ctx: StepContext): boolean {
  return changeHold(ctx, ctx.current()?.occurrence, () => false);
}

/**
 * `keylight step deliver`: the evidence check, then the delivery in the log.
 * Returns the step as its occurrence opened, and whether outstanding tells or
 * a fresh answer keep it open.
 */
export function deliver(
  ctx: StepContext,
  { session, occurrence, launch }: { session?: string; occurrence?: string; launch?: string },
) {
  for (;;) {
    const current = ctx.current();
    const step = ctx.opened(current?.occurrence === occurrence ? current : undefined);
    const problem = ctx.missingEvidence(step, current?.reviews);
    if (problem) return { problem };
    let reviewed = true;
    // Checked and logged under one lock, so a tell accepted meanwhile either refuses this delivery or withdraws it,
    // and a review started meanwhile has its evidence checked first.
    const refused = ctx.change((stored) => {
      reviewed = sameReviewEvidence(stepIn(stored, ctx.name)?.reviews, current?.reviews);
      if (!reviewed) return false;
      const obstacle = deliveryObstacle(stored, ctx.name, occurrence);
      if (obstacle) return obstacle;
      appendObservation(ctx.folder, ctx.name, { event: "delivery", session, occurrence, launch });
      return false;
    });
    if (!reviewed) continue;
    if (refused) return { refused };
    return { step, pending: Boolean(ctx.current()?.pendingTells || current?.freshAnswer) };
  }
}
