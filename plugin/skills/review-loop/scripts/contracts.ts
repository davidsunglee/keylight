// Plain values a review's lifecycle reads and writes, shared by every store
// that keeps them. Each is JSON as it is persisted. Which submission of a
// native reviewer counts is read from them here, so the runtime and every
// host judge the same write.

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
  /** The request a native reviewer was last told to answer; a revised request still has to reach it. */
  request?: string;
  /** The request a native reviewer was reminded to submit its findings for, and how many of its turns had ended without them by then. */
  reminded?: { request: string; missed: number };
  /** The checkout a native reviewer's pane asks the person to trust, while Rex shows it asking and before the reviewer's first hook. */
  askingTrust?: string;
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
  /** The tell attempt whose resend or dismiss decision holds the reviewer's answer to the request. */
  awaitingDecision?: string;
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
export type ReviewerObservation = {
  launch: string;
  session: string;
  turn: string;
  at?: string;
} /** A prompt, with the request and tell attempt it carries by reference and the digest of its whole text. */ & (
  | { event: "prompt"; request?: string; ref?: string; digest?: string }
  /** A top-level write of the findings file for `request`, captured as the bytes digested by `sha256`. */
  | { event: "submission"; request: string; sha256: string }
  /** A top-level write of the acknowledgement file of tell attempt `ref`. */
  | { event: "acknowledgement"; ref: string }
  | { event: "turn-end"; background: number }
  /** A Stop that passed tell attempt `ref` into its turn, which continues instead of ending. */
  | { event: "tell-continue"; ref: string }
  | { event: "interrupt" }
);

/** The submission that counts so far, where it is in the log, and the turn whose end can finish it. */
interface SubmissionLink {
  index: number;
  turn: string;
  /** The turn ended with background work, which the next turn picks up. */
  continued: boolean;
  broken: boolean;
}

/** The link after one more observation of the session, or "finished" once a linked turn ends with nothing left running. */
function followLink(link: SubmissionLink, observation: ReviewerObservation): SubmissionLink | "finished" {
  if (link.broken) return link;
  let current = link;
  if (observation.turn !== link.turn) {
    if (!link.continued) return { ...link, broken: true };
    current = { ...link, turn: observation.turn, continued: false };
  }
  if (observation.event === "interrupt") return { ...current, broken: true };
  if (observation.event !== "turn-end") return current;
  return observation.background === 0 ? "finished" : { ...current, continued: true };
}

type Submission = Extract<ReviewerObservation, { event: "submission" }>;

/** Which launch and request a native reviewer's submission answers, and the conversation it was given, if any. */
export interface SubmissionScope {
  launchId: string;
  request: string;
  conversation?: string;
}

/**
 * The launch's submission for `request` that counts, with its place in
 * `observations`, or whether the last one's link broke. The session is the
 * one the launch was given, or, for a new Codex conversation, the first its
 * own agent reported. A top-level submission for the request counts once
 * its turn ends with nothing left running, or once a later turn ends so,
 * when each turn before it ended with background work that the next one
 * picked up; a later submission before then replaces it. Claude Code
 * reports no interrupt: a turn that begins while the submission's turn has
 * not ended breaks the link just as Codex's does.
 */
export function followSubmissions(
  observations: ReviewerObservation[],
  { launchId, request, conversation }: SubmissionScope,
) {
  const session = conversation ?? observations.find((observation) => observation.launch === launchId)?.session;
  let link: SubmissionLink | undefined;
  for (const [index, observation] of observations.entries()) {
    if (observation.launch !== launchId || observation.session !== session) continue;
    if (observation.event === "submission" && observation.request === request)
      link = { index, turn: observation.turn, continued: false, broken: false };
    else if (link) {
      const next = followLink(link, observation);
      if (next === "finished")
        return { session, counted: { index: link.index, submission: observations[link.index] as Submission } };
      link = next;
    }
  }
  return { session, broken: !!link?.broken };
}

/** The file a native reviewer writes its findings for `request` to, in its launch's private directory. */
export const findingsFileName = (request: string) => `findings-${request}.json`;

/** The file a native reviewer writes, in its launch's private directory, to acknowledge tell attempt `ref`. */
export const acknowledgementFileName = (ref: string) => `acknowledgement-${ref}`;

/**
 * The person's words, each exactly, between lines that carry the attempt's
 * reference, which none of the words contain, so a reader can tell where
 * each tell begins and ends.
 */
export function tellBlocks(ref: string, words: string[]): string[] {
  return words.map((text, index) => {
    const label = `tell ${index + 1} of ${words.length} · ${ref}`;
    return `--- ${label} ---\n${text}\n--- end of ${label} ---`;
  });
}

/** The current review of each boundary. */
export type ReviewsByBoundary = Partial<Record<string, Review>>;

/**
 * What keeps findings staged for the review from being accepted, of the
 * steering its host recorded: steering that has yet to reach the reviewer,
 * so findings that predate it cannot count, or the tell attempt `awaiting`
 * the person's resend or dismiss decision, its receipt uncertain, for which
 * findings written since are kept until they decide.
 */
export type SteeringObstacle = { unreached: true } | { awaiting: string };

/** What steering stands in the way of accepting `staged`, judged in the same locked change; nothing once none does. */
export type SteeringCheck = (review: Review, staged: StagedFindings) => SteeringObstacle | undefined;

/** The person's tells claimed for a native reviewer's next prompt, and the line that gives it. */
export interface Steered {
  ref: string;
  line: string;
  words: string[];
}

/** A prompt to a native reviewer's conversation, which can carry the tells waiting for it. */
export interface SteeringPrompt {
  launchId: string;
  /** The conversation the prompt reaches, by the id its hooks report. */
  session: string;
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

/** Commits one decision about the reviews, under whatever lock its store holds. */
export interface ReviewStore {
  change<T>(apply: (reviews: ReviewsByBoundary, steering?: SteeringCheck) => T): T;
}

/**
 * A decision the lifecycle reached: the review as it now stands, or why it
 * refused, with the round to be answered again once `revised`, and its
 * answer kept for the person's decision once `held`.
 */
export type Decision = { review: Review } | { refused: string; lost?: true; revised?: true; held?: true };
