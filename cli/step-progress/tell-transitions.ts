// A tell from acceptance to the supervisor's report: where it can go, its
// acceptance, the submission attempt the runner claims and its receipt, the
// person's resend or dismissal, and the reports. The runner and the
// supervisor's commands do the harness's part between these calls.

import { TaskError } from "../errors";
import { lendChange, lendSnapshot, processIsAlive, type RecordedRun, TaskRecord } from "../record";
import type { LaunchSettings, Step } from "../settings";
import type { StepContext } from "./context";
import { deriveStepState, type StepDerivation } from "./derive";
import { eventReader, openTurn, type StepEvent } from "./log";
import { freshAnswerKey } from "./questions";
import { reviewerTellEvents } from "./reviewer-tells";
import {
  canAskForAnswer,
  now,
  type StepWithTellProgress,
  type StoredProgress,
  type StoredStep,
  stepIn,
  type WithdrawnDelivery,
} from "./stored";
import {
  acknowledgeTellReport,
  attemptWords,
  checkResumeTurn as checkResumedAttempt,
  claimWaitingTells,
  decideAttempt,
  type LiveTellTarget,
  noteReceipt,
  observeAttempt,
  openOccurrence,
  submissionDigest,
  type TellAttempt,
  type TellDecision,
  type TellOutcome,
  type TellReceipt,
  tellMessage,
  tellReference,
  tellReport,
  toldDecisionsWith,
} from "./tells";
import { captureStepToken, eventsIfTargetUnchanged, logUnchanged, type StepToken, snapshotOf } from "./token";

/** The session a tell to a live step would reach, for the caller to ask its harness whether it is ready. */
export type TellReadiness =
  | { problem: string }
  | { pane: string; harness: LaunchSettings["harness"]; activityAt?: string; target?: LiveTellTarget };

/** Where a tell to an open step goes: resuming its exited session, or its live one. */
export type TellRoute =
  | { via: "resume"; token: StepToken; session: string; step: Step; launch: LaunchSettings }
  | { via: "live"; token: StepToken; live: TellReadiness };

/** The supervisor a report goes to, by its pane and, when it registered one, its session. */
export interface SupervisorIdentity {
  pane: string;
  session?: string;
}

export interface ClaimedTellReport {
  ref: string;
  outcome: TellOutcome;
  /** The condition key of the fresh completion decision the report asks for, if it asks for one. */
  freshAnswer?: string;
  choice?: { ref: string; words: string[] };
}

type AcceptanceTarget = Pick<LiveTellTarget, "step" | "occurrence" | "session" | "launch"> &
  Partial<Pick<LiveTellTarget, "pane" | "since">>;

function matchesTarget(stored: StoredProgress, run: RecordedRun, target: AcceptanceTarget) {
  const step = stored.steps[target.step];
  const runner = run.runner;
  return (
    run.openSupervisedStep() === target.step &&
    step?.occurrence === target.occurrence &&
    step.session?.id === target.session &&
    (!target.pane || (runner?.step === target.step && runner.pane === target.pane && runner.since === target.since))
  );
}

/** The live session a tell would reach, from the step as read and what its log showed. */
export function tellReadiness(
  ctx: StepContext,
  current: StepWithTellProgress | undefined,
  derived: StepDerivation,
): TellReadiness {
  const { name } = ctx;
  const runner = ctx.record.runner;
  const pane = runner?.pane;
  if (!pane || runner.step !== name || !current?.session) return { problem: `${name} has no live supervised runner.` };
  const { occurrence } = current;
  const session = current.session.id;
  const foreground = derived.foreground;
  const sampled = foreground?.pane === pane && derived.session === session ? foreground : undefined;
  const launch = sampled?.launch;
  const target =
    occurrence && session && launch
      ? { step: name, occurrence, pane, since: runner.since, launch, session, directory: sampled?.directory }
      : undefined;
  return { pane, harness: current.session.harness, activityAt: sampled?.activityAt, ...(target && { target }) };
}

/**
 * `keylight step tell`: where a tell to the open step would go, with the
 * token the caller passes to its acceptance once it has checked the target is
 * ready. A step whose session exited with its delivery awaiting confirmation,
 * or withdrawn, is resumed; any other reaches its live session. Refused once
 * it is confirmed.
 */
export function resolveTellRoute(ctx: StepContext): TellRoute {
  const { name } = ctx;
  ctx.reconcile();
  const current = ctx.current();
  if (current?.answer && current.answer.outcome !== "open") throw new TaskError(`${name} has already been confirmed.`);
  const configured = ctx.configured();
  const log = ctx.log();
  const step = ctx.opened(current);
  const derived = deriveStepState(log.events, step, current);
  const runner = ctx.record.runner;
  const exited = derived.cleanExit;
  if (!exited || !(derived.awaitingConfirmation || exited.withdrawn))
    return {
      via: "live",
      token: captureStepToken(name, current, runner, log),
      live: tellReadiness(ctx, current, derived),
    };
  const session = exited.session;
  const launch = configured.launch;
  if (
    !session ||
    current?.session?.id !== session ||
    !current.occurrence ||
    !launch ||
    current.session.harness !== launch.harness
  )
    throw new TaskError(`${name} has no identifiable recorded conversation to resume with its configured harness.`);
  const token = captureStepToken(name, current, runner, log, { launch: exited.launch, session });
  return { via: "resume", token, session, step, launch };
}

/** Whether a tell can still go where it was read to go, and the delivery it withdraws, if any. */
function stillReady(
  ctx: StepContext,
  token: StepToken,
  current: StepWithTellProgress,
  target: AcceptanceTarget,
): boolean | WithdrawnDelivery {
  const snapshot = snapshotOf(token);
  const log = ctx.log();
  const step = ctx.opened(current);
  if (snapshot.exited) {
    if (!logUnchanged(token, log)) return false;
    const latest = deriveStepState(log.events, step, current);
    if (latest.cleanExit?.withdrawn) return true;
    if (!latest.awaitingConfirmation) return false;
    return { eventCount: snapshot.log.count, exitedLaunch: snapshot.exited.launch };
  }
  const events = eventsIfTargetUnchanged(token, log, target, false);
  if (!events) return false;
  return deriveStepState(events, step, current).awaitingConfirmation ? { eventCount: events.length } : true;
}

function withdraw(step: StoredStep, withdrawal: WithdrawnDelivery, events: StepEvent[]) {
  const previous = step.withdrawnDelivery;
  const deliveredSince = events
    .slice(previous?.eventCount ?? 0)
    .some((event) => event.event === "delivery" && event.occurrence === step.occurrence);
  // Until a fresh delivery, a later tell keeps the earlier one's bound, so an answer between them cannot restore a withdrawn delivery.
  const sentBackAt = previous && !deliveredSince ? previous.sentBackAt : step.answer?.at;
  step.withdrawnDelivery = { ...withdrawal, ...(sentBackAt && { sentBackAt }) };
}

/**
 * Accepts a tell for where `token`'s read sent it: a live session, the
 * target the caller found ready, or an exited one, whose delivery it then
 * withdraws. Returns the tell's id.
 */
export function acceptTell(ctx: StepContext, token: StepToken, words: string, ready?: LiveTellTarget): string {
  const { name } = ctx;
  const snapshot = snapshotOf(token);
  const target: AcceptanceTarget | undefined = snapshot.exited
    ? {
        step: name,
        occurrence: snapshot.occurrence ?? "",
        session: snapshot.exited.session,
        launch: snapshot.exited.launch,
      }
    : ready;
  const id = crypto.randomUUID();
  ctx.change((stored, run) => {
    const current = stepIn(stored, name);
    const readiness =
      target && current && matchesTarget(stored, run, target) && stillReady(ctx, token, current, target);
    if (!readiness) throw new TaskError(`${name} changed. Check its status and try again.`);
    const step = stored.steps[name]!;
    if (step.answer && step.answer.outcome !== "open") throw new TaskError(`${name} has already been confirmed.`);
    const events = ctx.log().events;
    if (typeof readiness === "object") {
      withdraw(step, readiness, events);
      step.state = { is: "working" };
    } else if (!snapshot.exited) withdraw(step, { eventCount: events.length }, events);
    if (processIsAlive(step.checkingAnswer)) step.freshAnswer = true;
    const busy = snapshot.exited ? undefined : openTurn(ctx.log().events, target);
    stored.tells ??= [];
    stored.tells.push({
      id,
      at: now(),
      step: name,
      occurrence: target.occurrence,
      text: words,
      ...(busy && { target: busy }),
    });
  });
  return id;
}

function claim(
  ctx: StepContext,
  target: LiveTellTarget,
  events: (previous: TellAttempt | undefined) => StepEvent[] | undefined,
  resume?: { after: string },
) {
  let claimed: ReturnType<typeof claimWaitingTells>;
  ctx.change((stored, run) => {
    if (!matchesTarget(stored, run, target)) return false;
    const previous = stored.tellAttempts?.findLast(
      (attempt) => attempt.occurrence === target.occurrence && attempt.reviewNumber === undefined,
    );
    const observed = events(previous);
    if (!observed) return false;
    const changed = observeAttempt(previous, observed);
    claimed = claimWaitingTells(stored, target, resume);
    return !!claimed || changed;
  });
  return claimed;
}

/**
 * Claims the waiting tells as one submission attempt for the live session the
 * caller found ready. Refused once the runner or anything that decides where
 * the tell goes has changed since `token`'s read.
 */
export function claimSubmission(ctx: StepContext, token: StepToken, target: LiveTellTarget) {
  return claim(ctx, target, () => eventsIfTargetUnchanged(token, ctx.log(), target, true));
}

/**
 * Claims the waiting tells as the first message of a resumed session,
 * launched as `launch`: the marked tells, then `after`. Refused once the
 * runner or the log has changed since `token`'s read.
 */
export function claimResumeSubmission(
  ctx: StepContext,
  token: StepToken,
  { launch, after }: { launch: string; after: string },
) {
  const snapshot = snapshotOf(token);
  const { pane, since } = snapshot.runner ?? {};
  const session = ctx.current()?.session?.id;
  if (!pane || !since || !snapshot.occurrence || !session) return undefined;
  const target = { step: ctx.name, occurrence: snapshot.occurrence, launch, session, pane, since };
  return claim(
    ctx,
    target,
    () => {
      const log = ctx.log();
      return logUnchanged(token, log) ? log.events : undefined;
    },
    { after },
  );
}

export function recordReceipt(ctx: StepContext, ref: string, receipt: TellReceipt) {
  ctx.change((stored) => noteReceipt(stored, ref, receipt));
}

/** A resumed session that has not identified the turn for its first message makes its submission uncertain. */
export function checkResumeTurn(ctx: StepContext, ref: string) {
  ctx.change((stored) =>
    checkResumedAttempt(
      stored.tellAttempts?.find((attempt) => attempt.ref === ref),
      ctx.log().events,
    ),
  );
}

/** The person's resend or dismissal of a submission attempt; returns what to say. */
export function decideSubmission(ctx: StepContext, ref: string, action: TellDecision): string {
  const { name } = ctx;
  let result!: ReturnType<typeof decideAttempt>;
  ctx.change((stored) => {
    const attemptRef = ref.replace(/\/2$/, "");
    const attempt = stored.tellAttempts?.find((candidate) => candidate.ref === attemptRef && candidate.step === name);
    if (!attempt) throw new TaskError(`No tell attempt ${ref} was recorded for ${name}.`);
    if (openOccurrence(stored, name) !== attempt.occurrence)
      throw new TaskError(`Tell attempt ${ref} belongs to a previous occurrence of ${name}.`);
    const events =
      attempt.reviewNumber === undefined
        ? ctx.log().events
        : reviewerTellEvents(stored, attempt, (review) => ctx.reviewObservations(review));
    result = decideAttempt(attempt, ref, action, now(), events);
  });
  if (result.problem) throw new TaskError(result.problem);
  return result.message!;
}

/** Claims a report for this wait, without keeping the record locked while it wakes the supervisor. */
export function claimTellReport(
  record: TaskRecord,
  { pane, session }: SupervisorIdentity,
  ref: string,
  outcome: TellOutcome,
) {
  let claimed: ClaimedTellReport | undefined;
  lendChange(record, (stored: StoredProgress, run) => {
    if (!run.supervises(pane, session) || processIsAlive(stored.tellReporter)) return false;
    const attempt = stored.tellAttempts?.find((candidate) => candidate.ref === ref);
    const report = attempt && tellReport(stored, attempt);
    if (!attempt || report?.outcome !== outcome) return false;
    const current = stepIn(stored, attempt.step);
    const asksFreshAnswer =
      current?.freshAnswer &&
      current.occurrence === attempt.occurrence &&
      canAskForAnswer(current) &&
      current.lastTell === attempt.tells.at(-1);
    stored.tellReporter = process.pid;
    const choice = report.decisionRef && { ref: report.decisionRef, words: attemptWords(stored, attempt) };
    const freshAnswer = asksFreshAnswer ? freshAnswerKey(attempt.step, current.lastTell) : undefined;
    claimed = { ref, outcome, ...(freshAnswer && { freshAnswer }), ...(choice && { choice }) };
  });
  return claimed;
}

/** Releases the wait's claim, and acknowledges the report once it reached the supervisor. */
export function finishTellReport(
  record: TaskRecord,
  { pane, session }: SupervisorIdentity,
  { ref, outcome, choice, freshAnswer }: ClaimedTellReport,
  delivered: boolean,
) {
  lendChange(record, (stored: StoredProgress, run) => {
    if (stored.tellReporter !== process.pid) return false;
    stored.tellReporter = undefined;
    if (!delivered) return;
    const attempt = stored.tellAttempts?.find((candidate) => candidate.ref === ref);
    if (attempt) acknowledgeTellReport(attempt, outcome);
    const decision = attempt && choice && { step: attempt.step, told: toldDecisionsWith(stored, attempt, outcome) };
    run.toldSupervisor(pane, session, {
      ...(decision && { decision }),
      ...(freshAnswer && { condition: freshAnswer }),
    });
  });
}

interface Submission {
  occurrence?: string;
  launch?: string;
  session: string;
  message: string;
  promptId?: string;
}

/**
 * The submission attempt a hook's message belongs to, by its reference. Run
 * by the hook process without the lock: it reads the record, renamed into
 * place whole, only for a message that carries a tell reference.
 */
export function matchSubmission(folder: string, step: string, submission: Submission): string | undefined {
  const { occurrence, launch, session, message, promptId } = submission;
  const ref = tellReference(message);
  if (!occurrence || !launch || !ref) return;
  const record = TaskRecord.open(folder);
  const stored = record && lendSnapshot<StoredProgress>(record);
  const attempt = stored?.tellAttempts?.find(
    (a) =>
      a.ref === ref &&
      a.step === step &&
      a.reviewNumber === undefined &&
      a.occurrence === occurrence &&
      a.launch === launch &&
      a.session === session &&
      !a.turn,
  );
  if (!stored || !attempt) return;
  const events = eventReader(folder, step)();
  const sameLaunch = (e: StepEvent) => e.occurrence === occurrence && e.launch === launch && e.session === session;
  if (attempt.resumeDigest) {
    const first = events.find((e) => e.event === "prompt" && sameLaunch(e));
    const firstMessage = promptId ? first?.event === "prompt" && first.promptId === promptId : !first;
    return firstMessage && submissionDigest(message) === attempt.resumeDigest ? ref : undefined;
  }
  const prompted =
    !promptId ||
    events.some((e) => e.event === "tell-prompt" && sameLaunch(e) && e.ref === ref && e.promptId === promptId);
  if (prompted && message === tellMessage(ref, attemptWords(stored, attempt))) return ref;
}
