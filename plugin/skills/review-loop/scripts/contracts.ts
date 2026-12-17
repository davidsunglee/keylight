// Plain values a review's lifecycle reads and writes, shared by every store
// that keeps them. Each is JSON as it is persisted.

export type ReviewerHarness = "claude" | "codex";

/** Who reviews: a harness, and its model and effort, each left to the harness when absent. */
export interface ReviewerSettings {
  harness: ReviewerHarness;
  model?: string;
  effort?: string;
}

export type Verdict = "clean" | "findings";

/** Validated findings kept outside the reviewer's reach, identified by the request they answer. */
export interface StagedFindings {
  reviewNumber: number;
  round: number;
  requestId: string;
  verdict: Verdict;
  sha256: string;
}

/** One harness process working on a round, and the process that started it. */
export interface ReviewerLaunch {
  launchId: string;
  owner: number;
  /** The harness process, once it has started. */
  process?: number;
  /** The conversation it continues, or starts under an id chosen beforehand, once its process has started. */
  conversation?: string;
}

/**
 * The round a review is on. Its request id names the one submission that can
 * finish it; a replacement after a lost conversation gets a fresh one.
 */
export interface ReviewRound {
  round: number;
  requestId: string;
  launch?: ReviewerLaunch;
  /** Why the last launch ended without a result. */
  problem?: string;
  /** The harness no longer has the reviewer's conversation. */
  lost?: true;
  /** What the invoking session gave a replacement reviewer to go on. */
  replacement?: string;
  accepted?: StagedFindings;
}

/** A numbered review of one boundary, with the base and reviewer pinned at its first round. */
export interface Review {
  reviewNumber: number;
  boundary: string;
  prompt: string;
  base: string;
  reviewer: ReviewerSettings;
  conversation?: string;
  current: ReviewRound;
  /** The numbers of the earlier reviews of this boundary, which no other boundary may take. */
  superseded?: number[];
}

/** The current review of each boundary. */
export type ReviewsByBoundary = Partial<Record<string, Review>>;

/** Commits one decision about the reviews, under whatever lock its store holds. */
export interface ReviewStore {
  change<T>(apply: (reviews: ReviewsByBoundary) => T): T;
}

/** A decision the lifecycle reached: the review as it now stands, or why it refused. */
export type Decision = { review: Review } | { refused: string; lost?: true };
