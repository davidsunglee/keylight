// One pass over a review's current round: does the work its state calls for
// and stops. The lifecycle decides each step under the host's lock; Git,
// harness and file work happen here, between those decisions. A headless
// launch runs to its end within the pass; a native one is started in one
// pass and followed in later ones, so a pass never waits on the reviewer.
import type { Review, ReviewerLaunch } from "./contracts";
import { type Publication, publishFindings, stageFindings } from "./findings";
import { awaitingDecision, awaitingTrust, type LaunchRef, lostConversation, type ReviewLifecycle } from "./lifecycle";
import type { Conversation, ReviewerSession, Steered } from "./reviewer-session";

/** A prompt to a native reviewer's conversation, which can carry the tells waiting for it. */
export interface SteeringPrompt {
  launchId: string;
  /** The conversation the prompt reaches, by the id its hooks report. */
  session: string;
  request: string;
}

/**
 * The person's tells for a native reviewer, as a host that supervises the
 * review keeps them: claimed under the host's lock into the prompt that
 * carries them, the claim refused once the review moved on.
 */
export interface Steering {
  /** Whether tells wait for the reviewer, as the host last read them. */
  waiting(review: Review): boolean;
  /** The tells waiting for the reviewer, claimed into the prompt `line` makes for them; "waiting" while an earlier attempt is unsettled. */
  claim(review: Review, to: SteeringPrompt, line: (ref: string) => string): Steered | "waiting" | undefined;
  /** What the harness made of the prompt that carried the claimed tells. */
  received(ref: string, receipt: { receipt: "queued" | "failed"; problem?: string }): void;
}

export interface RoundWork {
  lifecycle: ReviewLifecycle;
  session: ReviewerSession;
  /** The process driving, recorded as the owner of each launch it claims. */
  owner: number;
  signal?: AbortSignal;
  steering?: Steering;
}

export type RoundOutcome = Publication | { waiting: string } | { problem: string; lost: true };

const refOf = ({ boundary, reviewNumber }: Review, launchId: string): LaunchRef => ({
  boundary,
  reviewNumber,
  launchId,
});

const WHERE = { native: "in a Rex pane", headless: "outside Rex" } as const;

/**
 * Closes the native reviewer's pane and forgets it. A pane Rex could not
 * close stays recorded, so a later pass can close it, and the problem is
 * returned.
 */
function closeKept(review: Review, work: RoundWork, kept: { launchId: string; pane?: string }, clean = false) {
  const problem = work.session.close(review, kept.launchId, kept.pane, clean);
  if (!problem) work.lifecycle.retirePane(refOf(review, kept.launchId));
  return problem;
}

/** Closes a clean review's native reviewer, once its result is published. */
function closeIfClean(review: Review, work: RoundWork, publication: Publication): RoundOutcome {
  const kept = review.pane;
  if (!("published" in publication) || publication.verdict !== "clean" || !kept) return publication;
  const problem = closeKept(review, work, kept, true);
  if (problem)
    return {
      problem: `${problem}\nThe clean findings are published at ${publication.published}. Retry round ${review.current.round} to close the pane.`,
    };
  return publication;
}

/** Stages the reviewer's answer, accepts it for the round and publishes it. */
function finish(
  review: Review,
  work: RoundWork,
  launchId: string,
  run: { findings: string; conversation?: string },
): RoundOutcome {
  const { lifecycle } = work;
  const ref = refOf(review, launchId);
  const staged = stageFindings(review, run.findings);
  if ("problem" in staged) {
    // A native reviewer that answered badly is closed; retrying the round resumes its conversation.
    const unclosed = review.pane?.launchId === launchId && closeKept(review, work, review.pane);
    const problem = unclosed ? `${staged.problem}\n${unclosed}` : staged.problem;
    lifecycle.releaseLaunch({ ...ref, problem, conversation: run.conversation });
    return { problem };
  }
  const accepted = lifecycle.acceptRound({
    boundary: review.boundary,
    launchId,
    conversation: run.conversation,
    ...staged,
  });
  // A revised request is the same round's work, which the reviewer is told next; a held answer waits for the person.
  if ("refused" in accepted)
    return accepted.revised || accepted.held ? { waiting: accepted.refused } : { problem: accepted.refused };
  return closeIfClean(accepted.review, work, publishFindings(accepted.review, staged.staged));
}

/**
 * The pane a native round reuses: the review's own, when its reviewer is
 * still open there, once it is idle to take the round's prompt. A kept pane
 * that cannot take the round is closed, so a new one does not run beside it.
 */
function paneToReuse(review: Review, work: RoundWork, previous?: ReviewerLaunch) {
  const { session } = work;
  const reusable = session.mode === "native" && !previous ? session.reusablePane(review) : undefined;
  if (reusable && "problem" in reusable) return reusable;
  const kept = reusable && { ...reusable, owner: work.owner, conversation: review.conversation };
  if (kept && !session.idle(review, kept))
    return {
      waiting: `The reviewer in pane ${kept.pane} is busy; round ${review.current.round} is sent once it is idle.`,
    };
  const unclosed = review.pane && !reusable && closeKept(review, work, review.pane);
  if (unclosed) return { problem: unclosed };
  return { reused: reusable };
}

/** The conversation a prompt to the launch reaches, once it is known before the reviewer reports it. */
function knownConversation(review: Review, conversation?: Conversation) {
  if (!conversation) return review.conversation;
  return "resume" in conversation ? conversation.resume : conversation.start;
}

/** Claims the tells waiting for the reviewer into a prompt to `session`, while nothing earlier is unsettled. */
function claimSteering(
  review: Review,
  work: RoundWork,
  launchId: string,
  session: string | undefined,
  line: (ref: string) => string,
) {
  if (!work.steering || !session) return undefined;
  return work.steering.claim(review, { launchId, session, request: review.current.requestId }, line);
}

/** Opens the round's native reviewer, or tells the one kept open, with the tells waiting for it, and returns while it works. */
async function startNative(
  review: Review,
  work: RoundWork,
  launch: { ref: LaunchRef; conversation?: Conversation; reuse?: string },
): Promise<RoundOutcome> {
  const { ref } = launch;
  const { session } = work;
  const steered = claimSteering(review, work, ref.launchId, knownConversation(review, launch.conversation), (tell) =>
    session.promptLine(review, tell),
  );
  const carried = typeof steered === "object" ? steered : undefined;
  const started = await session.start(review, { launchId: ref.launchId, ...launch, steered: carried });
  if (carried)
    work.steering?.received(
      carried.ref,
      "problem" in started ? { receipt: "failed", ...started } : { receipt: "queued" },
    );
  if ("problem" in started) {
    work.lifecycle.releaseLaunch({ ...ref, problem: started.problem });
    return { problem: started.problem };
  }
  work.lifecycle.recordProcess(ref, { ...started, request: review.current.requestId });
  return { waiting: `The reviewer works on round ${review.current.round} in pane ${started.pane}.` };
}

/** Whether the person's steering has yet to reach a native reviewer: tells waiting for it, or a request revised after steering it has not been told. */
function steeringDue(review: Review, work: RoundWork, current: ReviewerLaunch): boolean {
  const revised = (current.request ?? review.current.requestId) !== review.current.requestId;
  return !!work.steering && (revised || work.steering.waiting(review));
}

/**
 * Tells an idle native reviewer what its round now asks, once steering is
 * due: the tells waiting for it, or a request revised after steering it has
 * not yet been told. Nothing is sent while an earlier tell attempt is
 * unsettled.
 */
function steer(review: Review, work: RoundWork, current: ReviewerLaunch): string | undefined {
  const { session, steering } = work;
  const request = review.current.requestId;
  const revised = (current.request ?? request) !== request;
  if (!steering || !session.idle(review, current)) return undefined;
  const steered = claimSteering(review, work, current.launchId, current.conversation ?? review.conversation, (tell) =>
    session.promptLine(review, tell),
  );
  if (steered === "waiting" || (!steered && !revised)) return undefined;
  const problem = session.tell(review, current, steered);
  if (steered) steering.received(steered.ref, problem ? { receipt: "failed", problem } : { receipt: "queued" });
  if (problem) return `The reviewer in pane ${current.pane} could not be told the revised round: ${problem}`;
  work.lifecycle.recordProcess(refOf(review, current.launchId), { request });
}

async function launch(review: Review, work: RoundWork, previous?: ReviewerLaunch): Promise<RoundOutcome> {
  const { lifecycle, session } = work;
  if (review.mode && review.mode !== session.mode)
    return {
      problem: `Review ${review.reviewNumber} of ${review.boundary} runs its reviewer ${WHERE[review.mode]}, where its conversation is kept. Run its rounds there.`,
    };
  const problem = session.preflight(review);
  if (problem) return { problem };
  const pane = paneToReuse(review, work, previous);
  if (!("reused" in pane)) return pane;
  const { reused } = pane;
  const ref = refOf(review, reused?.launchId ?? crypto.randomUUID());
  const claimed = lifecycle.claimLaunch({
    ...ref,
    round: review.current.round,
    requestId: review.current.requestId,
    owner: work.owner,
    mode: session.mode,
    replacing: previous?.launchId,
  });
  // Another caller won the launch, or the round changed since the snapshot; the next pass sees which.
  if ("refused" in claimed) return { waiting: claimed.refused };
  const plan = reused ? {} : session.plan(claimed.review, previous);
  if ("problem" in plan) {
    lifecycle.releaseLaunch({ ...ref, problem: plan.problem, lost: true });
    return { problem: `${plan.problem} ${lostConversation(review)}`, lost: true };
  }
  if (session.mode === "native") return startNative(claimed.review, work, { ref, ...plan, reuse: reused?.pane });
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
  return finish(claimed.review, work, ref.launchId, run);
}

/** Closes a native reviewer's pane and releases its launch with `problem`; retrying the round resumes its conversation in a new pane. */
function releasePane(
  review: Review,
  work: RoundWork,
  launch: ReviewerLaunch,
  problem: string,
  conversation = launch.conversation,
): RoundOutcome {
  const unclosed = closeKept(review, work, launch);
  const reported = unclosed ? `${problem}\n${unclosed}` : problem;
  work.lifecycle.releaseLaunch({ ...refOf(review, launch.launchId), problem: reported, conversation });
  return { problem: reported };
}

const missedTwice = ({ current: { round } }: Review) =>
  `The reviewer twice ended its turn without writing its findings for round ${round} with its file-writing tool, the second time after a reminder. Retry round ${round} to resume its conversation in a new pane.`;

/**
 * A native reviewer whose turns ended `missed` times, with nothing running,
 * without its findings for the round's request: reminded once while idle,
 * the way the next round's prompt reaches it, and its launch released once a
 * later turn misses too.
 */
function remind(review: Review, work: RoundWork, current: ReviewerLaunch, missed: number): RoundOutcome | undefined {
  const request = review.current.requestId;
  const { reminded } = current;
  if (reminded?.request === request)
    return missed > reminded.missed ? releasePane(review, work, current, missedTwice(review)) : undefined;
  if (!work.session.idle(review, current)) return undefined;
  const problem = work.session.remind(review, current);
  if (problem)
    return { waiting: `The reviewer in pane ${current.pane} could not be reminded to submit its findings: ${problem}` };
  work.lifecycle.recordProcess(refOf(review, current.launchId), { reminded: { request, missed } });
  return {
    waiting: `The reviewer in pane ${current.pane} ended its turn without submitting its findings, and was reminded to write them with its file-writing tool.`,
  };
}

/**
 * Follows a native reviewer through its pane and hooks: finishes the round on
 * its submission, releases a pane gone without one, records whether its pane
 * asks to trust the checkout, for a caller that only waits, and otherwise
 * passes on the person's steering before reminding a reviewer that missed its
 * submission.
 */
function follow(review: Review, work: RoundWork, current: ReviewerLaunch): RoundOutcome {
  const followed = work.session.follow(review, current);
  const askingTrust = "waiting" in followed ? followed.askingTrust : undefined;
  if (askingTrust !== current.askingTrust)
    work.lifecycle.recordProcess(refOf(review, current.launchId), { askingTrust: askingTrust ?? null });
  if ("findings" in followed) return finish(review, work, current.launchId, followed);
  if ("gone" in followed)
    return releasePane(review, work, current, followed.gone, followed.conversation ?? current.conversation);
  if (followed.conversation && !current.conversation)
    work.lifecycle.recordProcess(refOf(review, current.launchId), { conversation: followed.conversation });
  const launch = { ...current, conversation: current.conversation ?? followed.conversation };
  const waiting = askingTrust ? awaitingTrust("The reviewer", current.pane!, askingTrust) : followed.waiting;
  if (steeringDue(review, work, launch)) return { waiting: steer(review, work, launch) ?? waiting };
  return (followed.missed && remind(review, work, launch, followed.missed)) || { waiting };
}

/**
 * Advances `review`, a snapshot of its store, as far as its state allows:
 * publishes an accepted result, follows a native reviewer, waits on a
 * headless launch still working, or launches the reviewer, taking over from
 * one that is gone.
 */
export async function driveRound(review: Review, work: RoundWork): Promise<RoundOutcome> {
  const { current } = review;
  if (current.accepted) return closeIfClean(review, work, publishFindings(review, current.accepted));
  if (current.lost) return { problem: lostConversation(review), lost: true };
  if (!current.launch) return launch(review, work);
  if (current.launch.pane) return follow(review, work, current.launch);
  const state = work.session.launchState(current.launch);
  if (state === "gone") return launch(review, work, current.launch);
  return {
    waiting:
      state === "running"
        ? `Another reviewer is working on round ${current.round} of review ${review.reviewNumber}.`
        : `Waiting for reviewer process ${current.launch.process}, which nobody follows any more, to exit.`,
  };
}

/**
 * Where the round stands for a caller that waits while another process
 * drives it: the accepted result, published if need be, once a clean
 * reviewer's pane is closed, the lost conversation, the person's decision
 * the reviewer's answer waits for, or the trust its pane asks for. Anything
 * else is still to come.
 */
export function awaitRound(review: Review): RoundOutcome {
  const { current, pane } = review;
  if (current.accepted) {
    const publication = publishFindings(review, current.accepted);
    if (!("published" in publication) || publication.verdict !== "clean" || !pane) return publication;
    return {
      waiting: `The implementation runner closes the reviewer's pane ${pane.pane} of review ${review.reviewNumber}, which is clean at round ${current.round}.`,
    };
  }
  if (current.lost) return { problem: lostConversation(review), lost: true };
  if (current.awaitingDecision) return { waiting: awaitingDecision(review, current.awaitingDecision) };
  const launch = current.launch;
  if (launch?.askingTrust && launch.pane)
    return { waiting: awaitingTrust("The reviewer", launch.pane, launch.askingTrust) };
  return { waiting: `The implementation runner drives round ${current.round} of review ${review.reviewNumber}.` };
}
