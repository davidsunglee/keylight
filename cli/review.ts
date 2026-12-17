// keylight step review: one round of a workflow review, asked for by the
// review-loop skill in the live session of an open implementation step. The
// step's progress keeps the review, which the step's evidence then requires;
// the review-loop runtime runs the reviewer. Under supervision the runner
// drives the round and this command reserves it and waits.

import { join } from "node:path";
import type { Review, ReviewerObservation, ReviewsByBoundary } from "../plugin/skills/review-loop/scripts/contracts";
import { type RoundArgs, roundDriver, runRound } from "../plugin/skills/review-loop/scripts/round-command";
import { TaskError } from "./errors";
import { readReviewContext } from "./evidence";
import { stepHarness } from "./harness";
import { TaskRecord } from "./record";
import type { Settings } from "./settings";
import { type TaskStep, taskSteps } from "./step-progress";

const ENTRY = join(import.meta.dir, "keylight.ts");

/** The command a reviewer's hooks hand each observation to, which logs it under the task's lock. */
const REVIEW_EVENT_COMMAND = [process.execPath, ENTRY, "step", "event", "review"];

/** Runs the round for the session `env` describes, in its step's checkout, and returns the round command's exit status. */
export function reviewStep(settings: Settings, env: Record<string, string | undefined>, args: RoundArgs) {
  const { KEYLIGHT_TASK: task, KEYLIGHT_TASK_FOLDER: folder, KEYLIGHT_STEP: name } = env;
  const context = readReviewContext(env);
  const record = folder ? TaskRecord.open(folder) : null;
  if (context === "absent" || !task || !folder || !name || !record)
    throw new TaskError(
      "keylight step review is run by the review-loop skill, in the live session of an implementation step.",
    );
  if (context === "unreadable")
    throw new TaskError(
      "This session's review context comes from another version of Keylight. Restart the step's session with this one; the review stays open.",
    );
  if (context.supervised && !context.pane)
    throw new TaskError("A supervised review runs its reviewer in a Rex pane, and this session names none.");
  const caller = context.supervised
    ? { launch: env.KEYLIGHT_STEP_LAUNCH, session: stepHarness(env)?.sessionId(env) }
    : undefined;
  const reviews = taskSteps(record, { task, settings }).step(name).reviews(context.occurrence, caller);
  return runRound(args, {
    checkout: reviews.checkout,
    env,
    reviewer: reviews.reviewer,
    store: () => reviews,
    pane: context.pane,
    observations: workflowObservations(reviews),
    drives: !context.supervised,
  });
}

type StepReviews = ReturnType<TaskStep["reviews"]>;

/** A workflow reviewer's hooks report to the review's own log in the task, through keylight, under the task's lock. */
const workflowObservations = (reviews: StepReviews) => ({
  destination: () => ({ command: REVIEW_EVENT_COMMAND, context: reviews.destination }),
  read: (review: Review) => reviews.observations(review),
  record: (review: Review, observation: ReviewerObservation) => reviews.record(review, observation),
});

/** Whether the runner still has work on a review: a round to launch or follow, or a clean reviewer's pane to close. */
function needsDriving(review: Review | undefined): review is Review {
  const current = review?.current;
  if (!current || current.lost) return false;
  if (current.accepted) return current.accepted.verdict === "clean" && review.pane !== undefined;
  return Boolean(current.launch) || !current.problem;
}

/**
 * The runner's share of a supervised step's reviews: each pass starts a
 * drive of every review that needs one and has none under way, so a pass
 * never waits on a reviewer, and the drive tells the reviewer the person's
 * words. A drive that stops short records why, for the round command
 * waiting on it.
 */
export function reviewDriver(step: TaskStep, pane: string | undefined, env: Record<string, string | undefined>) {
  const underWay = new Set<string>();
  let bound: { occurrence: string; drive: (review: Review) => Promise<unknown>; reviews: StepReviews } | undefined;
  return (occurrence: string, reviews: ReviewsByBoundary | undefined) => {
    const due = Object.values(reviews ?? {}).filter(needsDriving);
    if (!due.length) return;
    if (bound?.occurrence !== occurrence) {
      const stepReviews = step.reviews(occurrence);
      const host = { checkout: stepReviews.checkout, env, pane, observations: workflowObservations(stepReviews) };
      bound = {
        occurrence,
        drive: roundDriver(host, stepReviews.lifecycle, stepReviews.steering),
        reviews: stepReviews,
      };
    }
    const { drive, reviews: bindings } = bound;
    for (const review of due) {
      const key = `${review.boundary}:${review.reviewNumber}`;
      if (underWay.has(key)) continue;
      underWay.add(key);
      void drive(review)
        .then((outcome) => {
          const stopped = outcome as { problem?: string; lost?: true; published?: string };
          const { reviewNumber, boundary, current } = review;
          if (stopped.problem && !stopped.lost)
            bindings.lifecycle.noteProblem({
              boundary,
              reviewNumber,
              requestId: current.requestId,
              problem: stopped.problem,
            });
          if (stopped.published || stopped.problem) bindings.release(review);
        })
        .catch((error) => console.error(`keylight: review ${review.reviewNumber} of ${review.boundary}: ${error}`))
        .finally(() => underWay.delete(key));
    }
  };
}
