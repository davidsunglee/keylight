// The reviews an implementation step starts, kept in the task record beside
// its steps so that they outlive each occurrence. The review-loop runtime's
// lifecycle decides every change; this binds it to the record's lock, for the
// live session of the step's open occurrence only. A tell for a review's
// reviewer and the reviewer's verdict race under that lock: whichever
// commits first decides whether the round must be answered again.

import {
  followSubmissions,
  type Review,
  type ReviewerObservation,
  type ReviewStore,
  type ReviewsByBoundary,
  type StagedFindings,
  type SteeringObstacle,
} from "../../plugin/skills/review-loop/scripts/contracts";
import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";
import { TaskError } from "../errors";
import { stepCwd } from "../evidence";
import { lendChange, processIsAlive, type RecordedRun, type TaskRecord } from "../record";
import type { StepContext } from "./context";
import { appendReviewObservation, type LogRead, reviewObservationReader } from "./log";
import { acknowledgeReviewerAttempt, openReviewerTurn, passToReviewer, type ReviewerTurnHook } from "./mid-turn";
import { reconcileReviewerAttempts, reviewerSteering } from "./reviewer-tells";
import { now, type StoredProgress } from "./stored";
import { awaitingResend, recipientAttempts, type TellRecipient, unclaimedTells, unsettledAttempts } from "./tell-state";
import { acknowledgedLater, awaitsDecision, type TellAttempt } from "./tells";

/** The session asking for a review under supervision: its launch and harness session, which must be the step's live ones. */
export interface ReviewCaller {
  launch?: string;
  session?: string;
}

/** Why `caller` is not the occurrence's live launch: launched last, not exited, in the step's recorded session. */
function callerProblem(ctx: StepContext, occurrence: string, caller: ReviewCaller, log: LogRead): string | undefined {
  const launches = log.events.filter((event) => event.occurrence === occurrence && event.event === "launch");
  const latest = launches.at(-1)?.launch;
  const exited = log.events.some((event) => event.event === "exit" && event.launch === latest);
  const recorded = ctx.current()?.session?.id;
  if (!caller.launch || caller.launch !== latest || exited)
    return `The session asking for this review is not the live launch of ${ctx.name}.`;
  if (recorded && caller.session && caller.session !== recorded)
    return `The session asking for this review is not the one ${ctx.name} runs.`;
}

/**
 * The reviews the live session of `occurrence` starts: the lifecycle bound to
 * the record, each decision committed while that occurrence is still the
 * step's open one, with where the step's work is and who reviews it. Refused
 * for a step that implements nothing, or an occurrence no longer open.
 */
export function stepReviews(ctx: StepContext, occurrence: string, caller?: ReviewCaller) {
  const { name } = ctx;
  const gone = `The ${name} session that asked for this review is no longer the step's open one.`;
  ctx.record.reload();
  const current = ctx.current();
  if (current?.status !== "open" || current.occurrence !== occurrence) throw new TaskError(gone);
  const notCaller = caller && callerProblem(ctx, occurrence, caller, ctx.log());
  if (notCaller) throw new TaskError(notCaller);
  const { step, reviewPolicy, reviewer } = ctx.configured();
  if (!reviewPolicy)
    throw new TaskError(`${name} runs ${step.skill}, which implements nothing a workflow review checks.`);
  const store: ReviewStore = {
    change<T>(apply: Parameters<ReviewStore["change"]>[0]): T {
      let decided: { result: T } | undefined;
      ctx.change((stored) => {
        const open = stored.steps[name];
        if (open?.status !== "open" || open.occurrence !== occurrence) throw new TaskError(gone);
        const reviews = stored.reviews?.[name] ?? {};
        const before = JSON.stringify([reviews, stored.tellAttempts]);
        reconcileReviewerAttempts(stored, name, (review) => ctx.reviewObservations(review));
        const session = { step: name, occurrence };
        decided = {
          result: apply(reviews, (review, staged) =>
            steeringObstacle(stored, session, review, staged, ctx.reviewObservations(review)),
          ) as T,
        };
        if (JSON.stringify([reviews, stored.tellAttempts]) === before) return false;
        stored.reviews = { ...stored.reviews, [name]: reviews };
      });
      return decided!.result;
    },
  };
  const lifecycle = reviewLifecycle(store);
  return {
    lifecycle,
    checkout: stepCwd(ctx.opened(current), ctx.record),
    reviewer,
    /** The task folder and step a reviewer's hooks name when they report. */
    destination: { folder: ctx.folder, step: name },
    /** What the review's native reviewer observed, from its own log; a reader is kept while its review is open. */
    observations: (review: Review) => ctx.reviewObservations(review),
    /** Records what the reviewer session saw that no hook reported, in the review's log. */
    record(_review: Review, observation: ReviewerObservation) {
      logReviewObservations(ctx.record, name, { observations: [observation] });
    },
    /** The person's tells for each review's reviewer, which the runner's driver claims into its prompts. */
    steering: reviewerSteering(ctx, occurrence),
    /** Releases the reader of a review that needs no more following. */
    release(review: Review) {
      ctx.releaseReviewObservations(review);
    },
    /** The current review of `boundary`, read again from the record. */
    read(boundary: string) {
      ctx.record.reload();
      return ctx.progress().reviews?.[name]?.[boundary];
    },
  };
}

/** What an evidence check of the reviews relies on: each boundary's review, its round and request, and the result it accepted. */
function evidenceOf(reviews: ReviewsByBoundary = {}) {
  return JSON.stringify(
    Object.keys(reviews)
      .sort()
      .map((boundary) => {
        const review = reviews[boundary];
        return [
          boundary,
          review?.reviewNumber,
          review?.current.round,
          review?.current.requestId,
          review?.current.accepted,
        ];
      }),
  );
}

/** Whether two reads of a step's reviews give its evidence check the same thing to verify. */
export const sameReviewEvidence = (a: ReviewsByBoundary | undefined, b: ReviewsByBoundary | undefined) =>
  evidenceOf(a) === evidenceOf(b);

/**
 * What the person's steering for the review means for accepting `staged`.
 * It has yet to reach the reviewer, so the findings could not have followed
 * it, while a tell no attempt claimed or a resend not yet made waits, while
 * an attempt has no turn that started on it and no acknowledgement, or when
 * the findings came before an acknowledgement written in a later turn than
 * its tell was passed into. An attempt whose uncertain receipt awaits the
 * person's decision instead holds findings the reviewer wrote after that
 * attempt's turn, so the reviewer answers again at most once for it.
 */
function steeringObstacle(
  stored: StoredProgress,
  session: TellRecipient,
  review: Review,
  staged: StagedFindings,
  observations: ReviewerObservation[],
): SteeringObstacle | undefined {
  const recipient = { ...session, reviewNumber: review.reviewNumber };
  const unreached = { unreached: true as const };
  if (unclaimedTells(stored, recipient).length) return unreached;
  const submitted = submissionOf(observations, review, staged);
  const before = (attempt: TellAttempt) => !submitted || submitted.index < acknowledgementIndex(observations, attempt);
  if (recipientAttempts(stored, recipient).some((attempt) => acknowledgedLater(attempt) && before(attempt)))
    return unreached;
  let awaiting: string | undefined;
  for (const attempt of unsettledAttempts(stored, recipient)) {
    if (awaitingResend(attempt)) return unreached;
    if (attempt.turn || attempt.acknowledgedAt) continue;
    if (!awaitsDecision(attempt) || !submitted || !answeredSince(submitted, attempt)) return unreached;
    awaiting ??= attempt.ref;
  }
  return awaiting ? { awaiting } : undefined;
}

/** The submission that finished the round with the staged findings, by its place in the review's log. */
function submissionOf(observations: ReviewerObservation[], review: Review, staged: StagedFindings) {
  const launch = review.current.launch;
  const counted =
    launch &&
    followSubmissions(observations, {
      launchId: launch.launchId,
      request: staged.requestId,
      conversation: launch.conversation,
    }).counted;
  if (counted?.submission.sha256 !== staged.sha256) return undefined;
  const { index, submission } = counted;
  return { index, turn: submission.turn, at: submission.at ?? "" };
}

/** Where the review's log holds the acknowledgement that settled `attempt`; past its end if nowhere. */
function acknowledgementIndex(observations: ReviewerObservation[], attempt: TellAttempt) {
  const index = observations.findIndex(
    (each) =>
      each.event === "acknowledgement" &&
      each.ref === attempt.ref &&
      each.launch === attempt.launch &&
      each.session === attempt.session &&
      each.turn === attempt.turn,
  );
  return index === -1 ? observations.length : index;
}

/** Whether findings were written after the attempt was claimed, outside the turn it was passed into. */
const answeredSince = (submitted: { turn: string; at: string }, attempt: TellAttempt) =>
  !!attempt.at && submitted.at > attempt.at && submitted.turn !== attempt.target;

/** What a tell for a numbered review's reviewer was read to reach: the review as read and, while a round runs in a pane, its launch. */
export interface ReviewerTellRoute {
  occurrence: string;
  boundary: string;
  reviewNumber: number;
  round: number;
  launch?: { launchId: string; pane: string; harness: Review["reviewer"]["harness"] };
}

/**
 * `keylight step tell --reviewer`: the current review of `boundary` a tell
 * would go to, refused once it is clean, its conversation is lost, its
 * reviewer runs outside Rex, or the step is confirmed.
 */
export function resolveReviewerRoute(ctx: StepContext, boundary: string): ReviewerTellRoute {
  const { name } = ctx;
  ctx.record.reload();
  const current = ctx.current();
  if (current?.status !== "open" || !current.occurrence) throw new TaskError(`${name} is not open.`);
  if (current.answer && current.answer.outcome !== "open") throw new TaskError(`${name} has already been confirmed.`);
  const review = current.reviews?.[boundary];
  if (!review) throw new TaskError(`${name} has no review of ${boundary}.`);
  const refused = lateTell(review);
  if (refused) throw new TaskError(refused);
  const launch = review.current.launch;
  return {
    occurrence: current.occurrence,
    boundary,
    reviewNumber: review.reviewNumber,
    round: review.current.round,
    ...(launch?.pane &&
      !review.current.accepted && {
        launch: { launchId: launch.launchId, pane: launch.pane, harness: review.reviewer.harness },
      }),
  };
}

/** Why the review takes no more tells: its clean verdict won, its reviewer's conversation is gone, or no prompt in a pane can reach its reviewer. */
function lateTell(review: Review) {
  const named = `Review ${review.reviewNumber} of ${review.boundary}`;
  if (review.mode === "headless") return `${named} runs its reviewer outside Rex, where no tell can reach it.`;
  if (review.current.accepted?.verdict === "clean")
    return `${named} is already clean at round ${review.current.round}, so its reviewer takes no more tells.`;
  if (review.current.lost)
    return `${named} lost its reviewer's conversation at round ${review.current.round}, so no tell can reach it.`;
}

/**
 * Accepts a tell for the reviewer `route` was read to reach, and returns its
 * id. During an open round it revises the round's request, so only findings
 * the reviewer writes after the tell can finish the round; after a findings
 * verdict it waits for the next round's prompt. Refused once the review is
 * clean, or changed since the read. A tell during the reviewer's busy turn
 * targets that turn, for its hooks to pass on.
 */
export function acceptReviewerTell(ctx: StepContext, route: ReviewerTellRoute, words: string): string {
  const { name } = ctx;
  const id = crypto.randomUUID();
  ctx.change((stored, run) => {
    const { step, reviews, review, running } = routedReview(stored, run, name, route);
    const session = review.current.launch?.conversation ?? review.conversation;
    const busy = running && session ? openReviewerTurn(ctx.reviewObservations(review), running, session) : undefined;
    if (!review.current.accepted) {
      const revision = { ...route, round: review.current.round, requestId: crypto.randomUUID() };
      const revised = reviewLifecycle({ change: (apply) => apply(reviews) }).reviseRequest(revision);
      if ("refused" in revised) throw new TaskError(revised.refused);
    }
    if (processIsAlive(step.checkingAnswer)) step.freshAnswer = true;
    stored.tells ??= [];
    stored.tells.push({
      id,
      at: now(),
      step: name,
      occurrence: route.occurrence,
      reviewNumber: route.reviewNumber,
      text: words,
      ...(busy && { target: busy }),
    });
  });
  return id;
}

/**
 * The step and the review `route` was read to reach, as the locked record
 * holds them, unless either changed, the review takes no more tells, or no
 * supervised runner drives the step: only the runner's driver prompts an
 * idle reviewer with the person's words.
 */
function routedReview(stored: StoredProgress, run: RecordedRun, name: string, route: ReviewerTellRoute) {
  const step = stored.steps[name];
  if (step?.status !== "open" || step.occurrence !== route.occurrence)
    throw new TaskError(`${name} changed. Check its status and try again.`);
  if (run.openSupervisedStep() !== name || run.runner?.step !== name)
    throw new TaskError(`${name} has no supervised runner to pass its reviewer the person's words.`);
  if (step.answer && step.answer.outcome !== "open") throw new TaskError(`${name} has already been confirmed.`);
  const reviews = stored.reviews?.[name] ?? {};
  const review = reviews[route.boundary];
  const changed = `Review ${route.reviewNumber} of ${route.boundary} changed. Check its status and try again.`;
  if (review?.reviewNumber !== route.reviewNumber) throw new TaskError(changed);
  const late = lateTell(review);
  if (late) throw new TaskError(late);
  const launch = review.current.launch;
  const running = launch?.pane && !review.current.accepted ? launch.launchId : undefined;
  if (running !== route.launch?.launchId) throw new TaskError(changed);
  return { step, reviews, review, running };
}

/** The step's recorded review whose current launch, or kept pane, is `launch`. */
const reviewOwning = (stored: StoredProgress, step: string, launch: string) =>
  Object.values(stored.reviews?.[step] ?? {}).find(
    (review) => review?.current.launch?.launchId === launch || review?.pane?.launchId === launch,
  );

/** What a reviewer's hook reported: what its agent did, and the point in its busy turn where tells can pass. */
export interface ReviewerReport {
  observations: ReviewerObservation[];
  point?: ReviewerTurnHook;
}

/**
 * Appends what a reviewer's hook observed to the log of the step's review
 * whose current launch, or kept pane, it names, under the record's lock, and
 * settles what it says of the person's tells: a prompt keeps the attempt it
 * carries only when it is that attempt's whole prompt, an acknowledgement
 * file marks its attempt received, and a point in the busy turn takes the
 * tells waiting for it. An observation no recorded review owns, such as one
 * from a retired launch, is dropped. Returns the tells passed, for the hook
 * to print in the review's harness's form.
 */
export function logReviewObservations(record: TaskRecord, step: string, report: ReviewerReport) {
  const launch = report.point?.launch ?? report.observations[0]?.launch;
  let passed: { message: string; hook: ReviewerTurnHook["hook"]; harness: Review["reviewer"]["harness"] } | undefined;
  if (!launch) return passed;
  lendChange<StoredProgress, boolean>(record, (stored) => {
    const owner = reviewOwning(stored, step, launch);
    if (!owner) return false;
    const recipient = openRecipient(stored, step, owner);
    const log = reviewLog(record.folder, owner);
    const own = report.observations.filter((each) => each.launch === launch);
    const acknowledged = settleObservations(stored, log, own, recipient);
    const { point } = report;
    const claimed = point && recipient && passToReviewer(stored, recipient, owner, point, log.logged);
    if (claimed) passed = { message: claimed.message, hook: point.hook, harness: owner.reviewer.harness };
    endTurns(log, own, claimed && point.hook === "stop" ? { ...point, ref: claimed.ref } : undefined);
    return acknowledged || !!claimed;
  });
  return passed;
}

/** Logs the turn ends the hook reported, unless its Stop passed tells, which continues the turn instead. */
function endTurns(
  log: ReturnType<typeof reviewLog>,
  observations: ReviewerObservation[],
  continued: (ReviewerTurnHook & { ref: string }) | undefined,
) {
  if (continued) {
    const { launch, session, turn, ref } = continued;
    log.append({ launch, session, turn, event: "tell-continue", ref });
    return;
  }
  for (const observation of observations) if (observation.event === "turn-end") log.append(observation);
}

/** The review's reviewer as a recipient of the step's open occurrence, if the step is open. */
function openRecipient(stored: StoredProgress, step: string, review: Review) {
  const open = stored.steps[step];
  if (open?.status !== "open" || !open.occurrence) return undefined;
  return { step, occurrence: open.occurrence, reviewNumber: review.reviewNumber };
}

/**
 * Logs every observation but a turn's end, which waits on whether a Stop
 * passes tells, and acknowledges the attempts whose files the reviewer
 * wrote. Returns whether it acknowledged one.
 */
function settleObservations(
  stored: StoredProgress,
  log: ReturnType<typeof reviewLog>,
  observations: ReviewerObservation[],
  recipient: Required<TellRecipient> | undefined,
) {
  let acknowledged = false;
  for (const observation of observations) {
    if (observation.event === "turn-end") continue;
    const entry = observation.event === "prompt" ? verifiedPrompt(stored, recipient, observation) : observation;
    log.append(entry);
    if (entry.event === "acknowledgement" && recipient)
      acknowledged = acknowledgeReviewerAttempt(stored, recipient, entry, log.logged) || acknowledged;
  }
  return acknowledged;
}

/** A review's log as read under the lock, appended to as the hook's observations are settled. */
function reviewLog(folder: string, review: Review) {
  const logged = [...reviewObservationReader(folder, review)()];
  return {
    logged,
    append(observation: ReviewerObservation) {
      appendReviewObservation(folder, review, observation);
      logged.push({ at: now(), ...observation });
    },
  };
}

/** A prompt that carries a tell attempt by reference counts as that attempt's only when it is the attempt's whole prompt. */
function verifiedPrompt(
  stored: StoredProgress,
  recipient: Required<TellRecipient> | undefined,
  prompt: Extract<ReviewerObservation, { event: "prompt" }>,
): ReviewerObservation {
  const { ref, digest, ...observed } = prompt;
  const attempt =
    ref &&
    recipient &&
    stored.tellAttempts?.find(
      (candidate) =>
        candidate.ref === ref &&
        candidate.step === recipient.step &&
        candidate.occurrence === recipient.occurrence &&
        candidate.reviewNumber === recipient.reviewNumber &&
        candidate.launch === prompt.launch &&
        candidate.session === prompt.session &&
        !candidate.hook &&
        !candidate.turn,
    );
  return attempt && attempt.resumeDigest === digest ? { ...observed, ref } : observed;
}
