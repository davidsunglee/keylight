// The reviews an implementation step starts, kept in the task record beside
// its steps so that they outlive each occurrence. The review-loop runtime's
// lifecycle decides every change; this binds it to the record's lock, for the
// live session of the step's open occurrence only.

import type { ReviewsByBoundary } from "../../plugin/skills/review-loop/scripts/contracts";
import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";
import { TaskError } from "../errors";
import { stepCwd } from "../evidence";
import type { StepContext } from "./context";

/**
 * The reviews the live session of `occurrence` starts: the lifecycle bound to
 * the record, each decision committed while that occurrence is still the
 * step's open one, with where the step's work is and who reviews it. Refused
 * for a step that implements nothing, or an occurrence no longer open.
 */
export function stepReviews(ctx: StepContext, occurrence: string) {
  const { name } = ctx;
  const gone = `The ${name} session that asked for this review is no longer the step's open one.`;
  ctx.record.reload();
  const current = ctx.current();
  if (current?.status !== "open" || current.occurrence !== occurrence) throw new TaskError(gone);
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
  return {
    lifecycle,
    checkout: stepCwd(ctx.opened(current), ctx.record),
    reviewer,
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
