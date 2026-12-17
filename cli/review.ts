// keylight step review: one round of a workflow review, asked for by the
// review-loop skill in the live session of an open implementation step. The
// step's progress keeps the review, which the step's evidence then requires;
// the review-loop runtime runs the reviewer.

import { type RoundArgs, runRound } from "../plugin/skills/review-loop/scripts/round-command";
import { TaskError } from "./errors";
import { readReviewContext } from "./evidence";
import { TaskRecord } from "./record";
import type { Settings } from "./settings";
import { taskSteps } from "./step-progress";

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
  const reviews = taskSteps(record, { task, settings }).step(name).reviews(context.occurrence);
  return runRound(args, { checkout: reviews.checkout, env, reviewer: reviews.reviewer, store: () => reviews });
}
