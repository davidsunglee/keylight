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

/** Where a reviewer runs: in a Rex pane of its own, or as a process per round outside Rex. */
export type ReviewerMode = "native" | "headless";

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
  /** The Rex pane a native reviewer runs in. */
  pane?: string;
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
  /** How its reviewer runs, fixed at its first launch: a conversation resumes only where it started. */
  mode?: ReviewerMode;
  /** A native reviewer kept open between rounds, the launch that opened it, and the last round it took. */
  pane?: { launchId: string; pane: string; round: number };
  current: ReviewRound;
  /** The numbers of the earlier reviews of this boundary, which no other boundary may take. */
  superseded?: number[];
}

/** What a native reviewer's own agent did, as its hooks reported it. Nothing here holds the reviewer's words. */
export type ReviewerObservation = { launch: string; session: string; turn: string } & (
  | { event: "prompt" }
  /** A top-level write of the findings file for `request`, captured as the bytes digested by `sha256`. */
  | { event: "submission"; request: string; sha256: string }
  | { event: "turn-end"; background: number }
  | { event: "interrupt" }
);

/** The current review of each boundary. */
export type ReviewsByBoundary = Partial<Record<string, Review>>;

/** Commits one decision about the reviews, under whatever lock its store holds. */
export interface ReviewStore {
  change<T>(apply: (reviews: ReviewsByBoundary) => T): T;
}

/** A decision the lifecycle reached: the review as it now stands, or why it refused. */
export type Decision = { review: Review } | { refused: string; lost?: true };
