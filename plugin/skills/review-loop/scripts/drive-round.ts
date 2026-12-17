// One pass over a review's current round: does the work its state calls for
// and stops. The lifecycle decides each step under the host's lock; Git,
// harness and file work happen here, between those decisions.
import type { Review, ReviewerLaunch } from "./contracts";
import { type Publication, publishFindings, stageFindings } from "./findings";
import { lostConversation, type ReviewLifecycle } from "./lifecycle";
import type { ReviewerSession } from "./reviewer-session";

export interface RoundWork {
  lifecycle: ReviewLifecycle;
  session: ReviewerSession;
  /** The process driving, recorded as the owner of each launch it claims. */
  owner: number;
  signal?: AbortSignal;
}

export type RoundOutcome = Publication | { waiting: string } | { problem: string; lost: true };

async function launch(review: Review, work: RoundWork, previous?: ReviewerLaunch): Promise<RoundOutcome> {
  const { lifecycle, session } = work;
  const problem = session.preflight(review);
  if (problem) return { problem };
  const { boundary, reviewNumber, current } = review;
  const ref = { boundary, reviewNumber, launchId: crypto.randomUUID() };
  const claimed = lifecycle.claimLaunch({
    ...ref,
    round: current.round,
    requestId: current.requestId,
    owner: work.owner,
    replacing: previous?.launchId,
  });
  // Another caller won the launch, or the round changed since the snapshot; the next pass sees which.
  if ("refused" in claimed) return { waiting: claimed.refused };
  const plan = session.plan(claimed.review, previous);
  if ("problem" in plan) {
    lifecycle.releaseLaunch({ ...ref, problem: plan.problem, lost: true });
    return { problem: `${plan.problem} ${lostConversation(review)}`, lost: true };
  }
  // A launch that throws stays claimed by this process, so a later pass takes it over once this process is gone.
  const run = await session.run(claimed.review, {
    launchId: ref.launchId,
    conversation: plan.conversation,
    started: (pid, conversation) => lifecycle.recordProcess(ref, { pid, conversation }),
    signal: work.signal,
  });
  if ("problem" in run) {
    lifecycle.releaseLaunch({ ...ref, ...run });
    return { problem: run.problem };
  }
  const staged = stageFindings(claimed.review, run.findings);
  if ("problem" in staged) {
    lifecycle.releaseLaunch({ ...ref, problem: staged.problem, conversation: run.conversation });
    return staged;
  }
  const accepted = lifecycle.acceptRound({
    boundary,
    launchId: ref.launchId,
    conversation: run.conversation,
    ...staged,
  });
  if ("refused" in accepted) return { problem: accepted.refused };
  return publishFindings(accepted.review, staged.staged);
}

/**
 * Advances `review`, a snapshot of its store, as far as its state allows:
 * publishes an accepted result, waits on a launch still working, or launches
 * the reviewer, taking over from one that is gone.
 */
export async function driveRound(review: Review, work: RoundWork): Promise<RoundOutcome> {
  const { current } = review;
  if (current.accepted) return publishFindings(review, current.accepted);
  if (current.lost) return { problem: lostConversation(review), lost: true };
  if (!current.launch) return launch(review, work);
  const state = work.session.launchState(current.launch);
  if (state === "gone") return launch(review, work, current.launch);
  return {
    waiting:
      state === "running"
        ? `Another reviewer is working on round ${current.round} of review ${review.reviewNumber}.`
        : `Waiting for reviewer process ${current.launch.process}, which nobody follows any more, to exit.`,
  };
}
