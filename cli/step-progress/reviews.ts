// The reviews an implementation step starts, kept in the task record beside
// its steps so that they outlive each occurrence. The review-loop runtime's
// lifecycle decides every change; this binds it to the record's lock, for the
// live session of the step's open occurrence only.

import type { Review, ReviewerObservation, ReviewsByBoundary } from "../../plugin/skills/review-loop/scripts/contracts";
import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";
import { TaskError } from "../errors";
import { stepCwd } from "../evidence";
import { lendChange, type TaskRecord } from "../record";
import type { StepContext } from "./context";
import { appendReviewObservation, type LogRead, reviewLogName, reviewObservationReader } from "./log";
import type { StoredProgress } from "./stored";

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
  const lifecycle = reviewLifecycle({
    change<T>(apply: (reviews: ReviewsByBoundary) => T): T {
      let decided: { result: T } | undefined;
      ctx.change((stored) => {
        const open = stored.steps[name];
        if (open?.status !== "open" || open.occurrence !== occurrence) throw new TaskError(gone);
        const reviews = stored.reviews?.[name] ?? {};
        const before = JSON.stringify(reviews);
        decided = { result: apply(reviews) };
        if (JSON.stringify(reviews) === before) return false;
        stored.reviews = { ...stored.reviews, [name]: reviews };
      });
      return decided!.result;
    },
  });
  const readers = new Map<string, () => ReviewerObservation[]>();
  return {
    lifecycle,
    checkout: stepCwd(ctx.opened(current), ctx.record),
    reviewer,
    /** The task folder and step a reviewer's hooks name when they report. */
    destination: { folder: ctx.folder, step: name },
    /** What the review's native reviewer observed, from its own log; a reader is kept while its review is open. */
    observations(review: Review) {
      const log = reviewLogName(review);
      const read = readers.get(log) ?? reviewObservationReader(ctx.folder, review);
      readers.set(log, read);
      return read();
    },
    /** Releases the reader of a review that needs no more following. */
    release(review: Review) {
      readers.delete(reviewLogName(review));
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
 * Appends what a reviewer's hook observed to the log of the step's review
 * whose current launch, or kept pane, it names, under the record's lock. An
 * observation no recorded review owns, such as one from a retired launch, is
 * dropped. The record itself is left as read.
 */
export function logReviewObservation(record: TaskRecord, step: string, observation: ReviewerObservation): void {
  lendChange<StoredProgress, false>(record, (stored) => {
    const owner = Object.values(stored.reviews?.[step] ?? {}).find(
      (review) =>
        review?.current.launch?.launchId === observation.launch || review?.pane?.launchId === observation.launch,
    );
    if (owner) appendReviewObservation(record.folder, owner, observation);
    return false;
  });
}
