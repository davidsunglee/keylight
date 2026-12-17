// One round of a numbered review, from the round command's arguments to the
// path of the round's accepted findings. The standalone entry and Keylight's
// workflow command both run it, each binding the lifecycle to its own store.
// Repeating a request returns, joins or recovers the same round; it never
// starts a second reviewer for it.
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Review, ReviewerHarness, ReviewerSettings } from "./contracts";
import { awaitRound, driveRound, type RoundOutcome, type RoundWork, type Steering } from "./drive-round";
import { applyReviewerChoices, type ReviewLifecycle } from "./lifecycle";
import type { ReviewObservations } from "./native-review";
import { isBoundary, reviewNumberOf } from "./review-paths";
import { resolveBase, reviewerChoiceProblem, reviewerSession } from "./reviewer-session";

type Env = Record<string, string | undefined>;

/** The round command's arguments, as given. */
export interface RoundArgs {
  boundary?: string;
  prompt?: string;
  round?: string;
  harness?: string;
  model?: string;
  effort?: string;
  "replacement-context"?: string;
}

/** Where a round runs and keeps its decisions. */
export interface RoundHost {
  /** The Git checkout under review. */
  checkout: string;
  env: Env;
  /** The reviewer a new review pins unless the caller chooses otherwise; the standalone reviewer when absent. */
  reviewer?: ReviewerSettings;
  /** The lifecycle over the store that keeps the reviews beside `prompt`, and a fresh read of a boundary's review. */
  store(prompt: string): { lifecycle: ReviewLifecycle; read(boundary: string): Review | undefined };
  /** The caller's Rex pane, below which a native reviewer opens; outside Rex the reviewer runs headless. */
  pane?: string;
  /** Where a native reviewer's hooks report, when not beside the review's rounds. */
  observations?: ReviewObservations;
  /** False when another process drives the round and this one only waits for its result. */
  drives?: boolean;
}

/** The reviewer of a review nobody chose one for. */
const STANDALONE_REVIEWER: ReviewerSettings = { harness: "codex", model: "gpt-6.1-sol", effort: "high" };

const WAIT_MS = 1000;
/** The exit status of a round whose reviewer conversation is gone. */
const LOST = 3;
/** The exit status of a round asked for with arguments that cannot name one. */
export const USAGE_ERROR = 2;

function fail(problem: string, code = 1): number {
  console.error(problem);
  return code;
}

/**
 * The prompt by its real path: a task's link is a symlink, which Codex cannot
 * write its output through, and a review asked for through the link and
 * through its folder is one review.
 */
function promptPath(prompt: string): string {
  const path = resolve(prompt);
  return existsSync(path) ? realpathSync(path) : path;
}

function roundRequest(args: RoundArgs) {
  const { boundary, prompt, round } = args;
  if (!boundary || !prompt || !round) return "--boundary, --prompt and --round are required.";
  if (!isBoundary(boundary)) return `The boundary must be lowercase kebab case, such as phase-3, not ${boundary}.`;
  const reviewNumber = reviewNumberOf(prompt);
  if (reviewNumber === undefined)
    return `The review prompt's file name must start with its number, such as 03-review-prompt-phase-3.md, not ${prompt}.`;
  if (!/^[1-9]\d*$/.test(round)) return `The round must be a positive whole number, not ${round}.`;
  const explicit: Partial<ReviewerSettings> = {
    ...(args.harness !== undefined && { harness: args.harness as ReviewerHarness }),
    ...(args.model !== undefined && { model: args.model }),
    ...(args.effort !== undefined && { effort: args.effort }),
  };
  return { boundary, prompt: promptPath(prompt), round: Number(round), reviewNumber, explicit };
}

/** The explicit choices over the reviewer the review already pinned, or over the configured one for a review not yet started. */
function chosenReviewer(explicit: Partial<ReviewerSettings>, configured: ReviewerSettings, pinned?: ReviewerSettings) {
  const reviewer = applyReviewerChoices(pinned ?? configured, explicit);
  return reviewerChoiceProblem(reviewer) ?? reviewer;
}

/**
 * Why waiting on a round should stop: the review moved on, or the round's
 * launch ended without a result. A request clears the last problem, so any
 * problem seen while waiting is new.
 */
function changedWhileWaiting(review: Review, next: Review | undefined) {
  if (next?.reviewNumber !== review.reviewNumber || next.current.round !== review.current.round)
    return `Review ${review.reviewNumber} moved past round ${review.current.round} while this command waited.`;
  // A lost conversation is left to the next pass, which reports it as lost.
  const { launch, accepted, lost, problem } = next.current;
  if (!launch && !accepted && !lost && problem) return problem;
}

/** Drives the round, or waits for its driver, until it is published or fails. */
async function followRound(
  review: Review,
  work: RoundWork,
  read: () => Review | undefined,
  drives: boolean,
): Promise<number> {
  const advance = drives ? (current: Review) => driveRound(current, work) : awaitRound;
  let said: string | undefined;
  for (;;) {
    const outcome = await advance(review);
    if ("published" in outcome) {
      console.log(outcome.published);
      return 0;
    }
    if ("problem" in outcome) return fail(outcome.problem, "lost" in outcome ? LOST : 1);
    if (outcome.waiting !== said) console.error(`${outcome.waiting} Waiting for it to finish.`);
    said = outcome.waiting;
    await Bun.sleep(WAIT_MS);
    if (work.signal?.aborted) return fail("The review was interrupted while waiting.");
    const next = read();
    const stop = changedWhileWaiting(review, next);
    if (stop) return fail(stop);
    review = next!;
  }
}

/** Runs the round `args` ask for, prints where its accepted findings are, and returns the exit status. */
export async function runRound(args: RoundArgs, host: RoundHost): Promise<number> {
  const request = roundRequest(args);
  if (typeof request === "string") return fail(request, USAGE_ERROR);
  const { lifecycle, read } = host.store(request.prompt);
  const started = read(request.boundary);
  const pinned = started?.reviewNumber === request.reviewNumber ? started.reviewer : undefined;
  const reviewer = chosenReviewer(request.explicit, host.reviewer ?? STANDALONE_REVIEWER, pinned);
  if (typeof reviewer === "string") return fail(reviewer, USAGE_ERROR);
  const decision = lifecycle.requestRound({
    ...request,
    reviewer,
    requestId: crypto.randomUUID(),
    base: resolveBase(host.checkout, request.prompt, host.env),
    replacementContext: args["replacement-context"],
  });
  if ("refused" in decision) return fail(decision.refused, decision.lost ? LOST : 1);
  const interrupt = new AbortController();
  const stop = interrupt.abort.bind(interrupt);
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    const session = reviewerSession(host.checkout, host.env, host);
    const work = { lifecycle, session, owner: process.pid, signal: interrupt.signal };
    return await followRound(decision.review, work, () => read(request.boundary), host.drives ?? true);
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}

/**
 * One pass over a review that another process waits on, for the host that
 * drives it and keeps the person's tells for its reviewer: the reviewer
 * session is made once, so its pane checks are shared between passes.
 */
export function roundDriver(
  host: Pick<RoundHost, "checkout" | "env" | "pane" | "observations">,
  lifecycle: ReviewLifecycle,
  steering?: Steering,
): (review: Review) => Promise<RoundOutcome> {
  const session = reviewerSession(host.checkout, host.env, host);
  return (review) => driveRound(review, { lifecycle, session, owner: process.pid, steering });
}
