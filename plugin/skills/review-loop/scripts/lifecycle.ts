// The rules for starting, launching, accepting, superseding and recovering a
// review. Each decision is synchronous and reads only the reviews its store
// hands it, so a host commits it inside its own lock and runs Git, harness and
// file work outside.
import type {
  Decision,
  Review,
  ReviewerLaunch,
  ReviewerMode,
  ReviewerSettings,
  ReviewStore,
  ReviewsByBoundary,
  StagedFindings,
  SteeringCheck,
} from "./contracts";

export interface RoundRequest {
  reviewNumber: number;
  boundary: string;
  prompt: string;
  round: number;
  /** Used only when this request reserves new work. */
  requestId: string;
  /** The settings a new review pins. */
  reviewer: ReviewerSettings;
  /** The caller's own choices, held against the settings a review already pinned. */
  explicit: Partial<ReviewerSettings>;
  /** The base a new review pins, or why it could not be resolved. */
  base: { commit: string } | { problem: string };
  replacementContext?: string;
}

export interface LaunchClaim {
  boundary: string;
  reviewNumber: number;
  round: number;
  requestId: string;
  launchId: string;
  owner: number;
  /** Headless unless given. */
  mode?: ReviewerMode;
  /** A launch the caller found gone, which this one takes over from. */
  replacing?: string;
}

export interface LaunchRef {
  boundary: string;
  reviewNumber: number;
  launchId: string;
}

export interface LaunchEnd extends LaunchRef {
  problem: string;
  conversation?: string;
  /** The harness confirmed the conversation is gone. */
  lost?: boolean;
}

export interface Acceptance {
  boundary: string;
  launchId: string;
  conversation?: string;
  staged: StagedFindings;
}

/** A fresh request for the round a review is on, once steering means its reviewer must answer again. */
export interface Revision {
  boundary: string;
  reviewNumber: number;
  round: number;
  requestId: string;
}

/** Explicit choices over a default. Choosing another harness drops the default's model and effort. */
export function applyReviewerChoices(base: ReviewerSettings, explicit: Partial<ReviewerSettings>): ReviewerSettings {
  const settings: ReviewerSettings =
    explicit.harness && explicit.harness !== base.harness ? { harness: explicit.harness } : { ...base };
  if (explicit.model !== undefined) settings.model = explicit.model;
  if (explicit.effort !== undefined) settings.effort = explicit.effort;
  return settings;
}

const named = (review: Pick<Review, "reviewNumber" | "boundary">) =>
  `review ${review.reviewNumber} of ${review.boundary}`;

/** What the invoking session does when its reviewer's conversation is gone. */
export const lostConversation = (review: Review) =>
  `The reviewer's conversation for ${named(review)} is gone. Retry round ${review.current.round} with --replacement-context and a brief for a new reviewer.`;

const lostRefusal = (review: Review): Decision => ({ refused: lostConversation(review), lost: true });

const isClean = (review: Review) => review.current.accepted?.verdict === "clean";

function pinnedMismatch(pinned: ReviewerSettings, explicit: Partial<ReviewerSettings>) {
  const fields = (["harness", "model", "effort"] as const).filter(
    (field) => explicit[field] !== undefined && explicit[field] !== pinned[field],
  );
  if (fields.length)
    return `It was pinned to ${JSON.stringify(pinned)} at round 1; a different ${fields.join(" and ")} needs a new review prompt.`;
}

function reserve(reviews: ReviewsByBoundary, request: RoundRequest, previous: Review | undefined): Decision {
  const { reviewNumber, boundary, round } = request;
  if (previous && !isClean(previous))
    return {
      refused: `${named(previous)} is still open at round ${previous.current.round}. Finish it before starting review ${reviewNumber}.`,
    };
  // Superseding forgets the review, and with it the only record of a pane still to close.
  if (previous?.pane)
    return {
      refused: `${named(previous)} is clean, but its reviewer's pane ${previous.pane.pane} is still open. Retry round ${previous.current.round} of it to close the pane before starting review ${reviewNumber}.`,
    };
  const taken = Object.values(reviews).find(
    (review) =>
      review &&
      review.boundary !== boundary &&
      (review.reviewNumber === reviewNumber || review.superseded?.includes(reviewNumber)),
  );
  if (taken) return { refused: `Review ${reviewNumber} already covers ${taken.boundary}. Use the next prompt number.` };
  if (round !== 1) return { refused: `${named(request)} has not started. Request round 1.` };
  if (request.replacementContext) return { refused: `${named(request)} has no lost conversation to replace.` };
  if ("problem" in request.base) return { refused: request.base.problem };
  const review: Review = {
    reviewNumber,
    boundary,
    prompt: request.prompt,
    base: request.base.commit,
    reviewer: request.reviewer,
    current: { round: 1, requestId: request.requestId },
    ...(previous && { superseded: [...(previous.superseded ?? []), previous.reviewNumber] }),
  };
  reviews[boundary] = review;
  return { review };
}

function continueReview(review: Review, request: RoundRequest): Decision {
  const { current } = review;
  if (request.round === current.round && current.lost) {
    if (!request.replacementContext) return lostRefusal(review);
    delete review.conversation;
    review.current = { round: current.round, requestId: request.requestId, replacement: request.replacementContext };
    return { review };
  }
  if (request.replacementContext)
    return { refused: `The reviewer's conversation for ${named(review)} is not lost. Retry without a replacement.` };
  if (request.round === current.round) {
    // Asking again is the caller's answer to the last launch's problem.
    if (!current.launch) delete current.problem;
    return { review };
  }
  if (request.round !== current.round + 1)
    return {
      refused: `${named(review)} is at round ${current.round}. Retry round ${current.round} or request round ${current.round + 1}.`,
    };
  if (!current.accepted) return { refused: `Round ${current.round} of ${named(review)} is still open.` };
  if (current.accepted.verdict === "clean")
    return {
      refused: `${named(review)} was clean at round ${current.round}. Review again under a newer review prompt.`,
    };
  review.current = { round: request.round, requestId: request.requestId };
  return { review };
}

function requestRound(reviews: ReviewsByBoundary, request: RoundRequest): Decision {
  const review = reviews[request.boundary];
  if (!review || request.reviewNumber > review.reviewNumber) return reserve(reviews, request, review);
  if (request.reviewNumber < review.reviewNumber)
    return { refused: `${named(request)} was superseded by review ${review.reviewNumber}.` };
  if (request.prompt !== review.prompt)
    return { refused: `${named(review)} belongs to ${review.prompt}, not ${request.prompt}.` };
  const mismatch = pinnedMismatch(review.reviewer, request.explicit);
  if (mismatch) return { refused: `${named(review)} cannot change its reviewer. ${mismatch}` };
  return continueReview(review, request);
}

function claimLaunch(reviews: ReviewsByBoundary, claim: LaunchClaim): Decision {
  const review = reviews[claim.boundary];
  const current = review?.current;
  if (
    !review ||
    !current ||
    review.reviewNumber !== claim.reviewNumber ||
    current.round !== claim.round ||
    current.requestId !== claim.requestId
  )
    return { refused: `The request for round ${claim.round} changed before its reviewer launched.` };
  if (current.lost) return lostRefusal(review);
  if (current.accepted) return { refused: `Round ${current.round} of ${named(review)} is already accepted.` };
  if (current.launch && current.launch.launchId !== claim.replacing)
    return { refused: `Another reviewer is already working on round ${current.round} of ${named(review)}.` };
  const mode = claim.mode ?? "headless";
  if (review.mode && review.mode !== mode)
    return { refused: `${named(review)} runs its reviewer ${review.mode}, where its conversation is kept.` };
  current.launch = { launchId: claim.launchId, owner: claim.owner };
  review.mode = mode;
  delete current.problem;
  return { review };
}

function launchOf(reviews: ReviewsByBoundary, { boundary, reviewNumber, launchId }: LaunchRef) {
  const review = reviews[boundary];
  if (review?.reviewNumber === reviewNumber && review.current.launch?.launchId === launchId)
    return { review, launch: review.current.launch };
}

/** What a launch reports once it runs: its process, or the pane a native reviewer runs in, its conversation, and the request it was told or reminded of. */
export interface Started {
  pid?: number;
  pane?: string;
  conversation?: string;
  request?: string;
  reminded?: ReviewerLaunch["reminded"];
  /** The checkout the pane asks to trust, or null once it no longer asks. */
  askingTrust?: string | null;
}

function recordProcess(reviews: ReviewsByBoundary, ref: LaunchRef, started: Started) {
  const owned = launchOf(reviews, ref);
  if (!owned) return;
  if (started.pid !== undefined) owned.launch.process = started.pid;
  if (started.pane) {
    owned.launch.pane = started.pane;
    owned.review.pane = { launchId: ref.launchId, pane: started.pane, round: owned.review.current.round };
  }
  if (started.conversation) owned.launch.conversation = started.conversation;
  if (started.request) owned.launch.request = started.request;
  if (started.reminded) owned.launch.reminded = started.reminded;
  if (started.askingTrust) owned.launch.askingTrust = started.askingTrust;
  else if (started.askingTrust === null) delete owned.launch.askingTrust;
}

/** Records why the current request could not launch, for whoever waits on it. */
function noteProblem(
  reviews: ReviewsByBoundary,
  {
    boundary,
    reviewNumber,
    requestId,
    problem,
  }: { boundary: string; reviewNumber: number; requestId: string; problem: string },
) {
  const current = reviews[boundary]?.reviewNumber === reviewNumber ? reviews[boundary]?.current : undefined;
  if (current?.requestId === requestId && !current.launch && !current.accepted) current.problem = problem;
}

/** Forgets the review's open pane, once it is closed or found gone. */
function retirePane(reviews: ReviewsByBoundary, { boundary, reviewNumber, launchId }: LaunchRef) {
  const review = reviews[boundary];
  if (review?.reviewNumber === reviewNumber && review.pane?.launchId === launchId) delete review.pane;
}

function releaseLaunch(reviews: ReviewsByBoundary, end: LaunchEnd) {
  const review = launchOf(reviews, end)?.review;
  if (!review) return;
  delete review.current.launch;
  review.current.problem = end.problem;
  if (end.lost) {
    review.current.lost = true;
    delete review.conversation;
  } else if (end.conversation) review.conversation = end.conversation;
}

/**
 * Retires the round's request for a fresh one, which the reviewer is told
 * next: an answer to the old one no longer finishes the round. Refused once
 * the round is accepted, when its findings stand.
 */
function reviseRequest(reviews: ReviewsByBoundary, { boundary, reviewNumber, round, requestId }: Revision): Decision {
  const review = reviews[boundary];
  if (review?.reviewNumber !== reviewNumber || review.current.round !== round)
    return { refused: `Review ${reviewNumber} of ${boundary} is no longer at round ${round}.` };
  if (review.current.accepted) return { refused: `Round ${round} of ${named(review)} is already accepted.` };
  review.current.requestId = requestId;
  delete review.current.awaitingDecision;
  return { review };
}

/** What a caller hears while `reviewer`'s pane asks the person to trust its checkout, as it may before the reviewer starts. */
export const awaitingTrust = (reviewer: string, pane: string, checkout: string) =>
  `${reviewer} in pane ${pane} is asking to trust ${checkout}. The person answers it there, and the round goes on once the reviewer starts.`;

/** Why the round waits with the reviewer's answer kept: the person has yet to decide on tell attempt `ref`. */
export const awaitingDecision = (review: Review, ref: string) =>
  `Round ${review.current.round} of ${named(review)} waits for the person to resend or dismiss tell attempt ${ref}, which the reviewer may not have received. Its answer since is kept: a dismissal accepts it, and a resend has the reviewer answer again.`;

function acceptRound(
  reviews: ReviewsByBoundary,
  { boundary, launchId, conversation, staged }: Acceptance,
  steering: SteeringCheck | undefined,
  revision: string,
): Decision {
  const review = reviews[boundary];
  const current = review?.current;
  if (!review || !current || review.reviewNumber !== staged.reviewNumber || current.round !== staged.round)
    return {
      refused: `These findings answer a request that is no longer current for review ${staged.reviewNumber}, round ${staged.round}.`,
    };
  if (current.requestId !== staged.requestId)
    return {
      refused: `The request these findings answer for round ${staged.round} of ${named(review)} is no longer current${current.accepted ? "" : ": it was revised"}.`,
      ...(!current.accepted && { revised: true as const }),
    };
  if (current.accepted)
    return current.accepted.sha256 === staged.sha256
      ? { review }
      : { refused: `Round ${current.round} of ${named(review)} already accepted other findings.` };
  if (current.launch?.launchId !== launchId)
    return { refused: `These findings came from a launch that no longer owns round ${current.round}.` };
  const obstacle = steering?.(review, staged);
  if (obstacle && "awaiting" in obstacle) {
    current.awaitingDecision = obstacle.awaiting;
    return { refused: awaitingDecision(review, obstacle.awaiting), held: true };
  }
  if (obstacle) {
    current.requestId = revision;
    delete current.awaitingDecision;
    return {
      refused: `The person steered the reviewer of ${named(review)} after it was told round ${current.round}, so it answers again.`,
      revised: true,
    };
  }
  current.accepted = staged;
  delete current.launch;
  delete current.problem;
  delete current.replacement;
  delete current.awaitingDecision;
  if (conversation) review.conversation = conversation;
  return { review };
}

/** The named decisions a driver may take, each committed through the host's store. */
export function reviewLifecycle(store: ReviewStore) {
  return {
    requestRound: (request: RoundRequest) => store.change((reviews) => requestRound(reviews, request)),
    claimLaunch: (claim: LaunchClaim) => store.change((reviews) => claimLaunch(reviews, claim)),
    recordProcess: (ref: LaunchRef, started: Started) =>
      store.change((reviews) => recordProcess(reviews, ref, started)),
    retirePane: (ref: LaunchRef) => store.change((reviews) => retirePane(reviews, ref)),
    noteProblem: (noted: Parameters<typeof noteProblem>[1]) => store.change((reviews) => noteProblem(reviews, noted)),
    releaseLaunch: (end: LaunchEnd) => store.change((reviews) => releaseLaunch(reviews, end)),
    reviseRequest: (revision: Revision) => store.change((reviews) => reviseRequest(reviews, revision)),
    /**
     * Accepts the findings unless steering has yet to reach the reviewer,
     * which revises the request instead, or a tell attempt awaits the
     * person's decision, which keeps them until then.
     */
    acceptRound: (acceptance: Acceptance) =>
      store.change((reviews, steering) => acceptRound(reviews, acceptance, steering, crypto.randomUUID())),
  };
}

export type ReviewLifecycle = ReturnType<typeof reviewLifecycle>;
