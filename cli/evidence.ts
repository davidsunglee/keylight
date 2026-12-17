// What a step should leave behind, and the environment a step's session and
// its check run with. The runner checks evidence when it concludes a step;
// `keylight step deliver` checks the same evidence earlier, for the session
// that delivered.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { phaseProgress } from "../core/documents";
import type { ReviewsByBoundary } from "../plugin/skills/review-loop/scripts/contracts";
import { REX_SESSION_VARS } from "../plugin/skills/review-loop/scripts/harness/rex-env";
import { hasCleanFindings } from "../plugin/skills/review-loop/scripts/verify-findings";
import { documentsIn } from "./documents";
import type { TaskRecord } from "./record";
import type { Settings, Step } from "./settings";

export interface EvidenceContext {
  task: string;
  folder: string;
  settings: Settings;
  record: TaskRecord;
}

/** What tells a step's session or check which task, step and task worktree it works on. */
export function stepVars(
  ctx: Pick<EvidenceContext, "task" | "folder" | "record">,
  name?: string,
): Record<string, string> {
  const vars: Record<string, string> = { KEYLIGHT_TASK: ctx.task, KEYLIGHT_TASK_FOLDER: ctx.folder };
  if (name) vars.KEYLIGHT_STEP = name;
  const worktree = ctx.record.taskWorktree;
  if (worktree) {
    vars.KEYLIGHT_TASK_WORKTREE = worktree.path;
    vars.KEYLIGHT_BASE_COMMIT = worktree.baseCommit;
  }
  return vars;
}

/** Names the open implementation occurrence whose live session may start workflow reviews. */
const REVIEW_CONTEXT = "KEYLIGHT_REVIEW_CONTEXT";

/** What a live implementation session's launch carries for the reviews it starts. */
export interface ReviewContext {
  occurrence: string;
  /** The session's Rex pane, below which a native reviewer opens. */
  pane?: string;
  /** The runner drives the session's reviews, and the round command only waits on them. */
  supervised?: true;
}

/** The variable a live implementation session is launched with, once its occurrence is open. */
export function reviewContextVars(context: ReviewContext): Record<string, string> {
  return { [REVIEW_CONTEXT]: JSON.stringify(context) };
}

/** The review context this process was launched with: absent, or unreadable when another Keylight wrote it. */
export function readReviewContext(env: Record<string, string | undefined>): ReviewContext | "absent" | "unreadable" {
  const value = env[REVIEW_CONTEXT];
  if (!value) return "absent";
  try {
    const { occurrence, pane, supervised } = (JSON.parse(value) ?? {}) as Partial<ReviewContext>;
    const valid =
      typeof occurrence === "string" &&
      occurrence &&
      (pane === undefined || (typeof pane === "string" && pane)) &&
      (supervised === undefined || supervised === true);
    return valid ? { occurrence, ...(pane && { pane }), ...(supervised && { supervised }) } : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Set by the runner for one session only, so neither a later session nor a check inherits them. */
const RUNNER_ONLY = [...REX_SESSION_VARS, "KEYLIGHT_STEP_OCCURRENCE", "KEYLIGHT_STEP_LAUNCH", REVIEW_CONTEXT];

/** The runner's environment for a step's session or check, without what would point either at the runner's pane or at another session. */
export function stepEnv(
  ctx: Pick<EvidenceContext, "task" | "folder" | "record">,
  name?: string,
): Record<string, string> {
  const inherited = Object.entries(process.env).filter(([key]) => !RUNNER_ONLY.includes(key));
  return { ...(Object.fromEntries(inherited) as Record<string, string>), ...stepVars(ctx, name) };
}

/**
 * Why the reviews the step started do not stand as evidence: each needs a
 * clean result, published exactly as accepted, and its reviewer's pane
 * closed, since only a pass over an open step retries that close.
 */
function reviewsProblem(reviews: ReviewsByBoundary): string | null {
  for (const [boundary, review] of Object.entries(reviews)) {
    if (!review) continue;
    const { round, accepted } = review.current;
    const named = `review ${review.reviewNumber} of ${boundary}`;
    if (hasCleanFindings(review)) {
      if (!review.pane) continue;
      return `${named} is clean, but its reviewer's pane ${review.pane.pane} is still open; retrying round ${round} closes it`;
    }
    if (!accepted) return `${named} has no accepted result for round ${round}`;
    if (accepted.verdict !== "clean") return `${named} has findings to remediate from round ${round}`;
    return `the published findings of ${named} differ from those accepted at round ${round}`;
  }
  return null;
}

/**
 * What step `name` should have left behind, with `reviews` the reviews it
 * started as one read of its progress saw them. Returns the problem, or null
 * when it is all there.
 */
export function missingEvidence(
  name: string,
  step: Step,
  ctx: EvidenceContext,
  cwd: string,
  reviews: ReviewsByBoundary = {},
): string | null {
  const find = documentsIn(ctx.folder, ctx.settings);
  if (step.produces && !find(step.produces)) {
    return `no ${step.produces} document was written to the task folder`;
  }
  if (step.phases) {
    const doc = find(step.phases);
    if (!doc) return `there is no ${step.phases} document`;
    const { total, done } = phaseProgress(readFileSync(join(ctx.folder, doc), "utf8"));
    if (!total) return `${doc} has no phases`;
    if (done < total) return `${done} of ${total} phases are marked done in ${doc}`;
  }
  if (step.check) {
    const result = Bun.spawnSync(["sh", "-c", step.check], {
      cwd,
      env: stepEnv(ctx, name),
      stdout: "ignore",
      stderr: "pipe",
    });
    if (result.exitCode !== 0)
      return `its check did not pass${result.stderr.length ? `: ${result.stderr.toString().trim().split("\n").at(-1)}` : ""}`;
  }
  return reviewsProblem(reviews);
}

/** Where a step's session and its check run: the task worktree for a step that runs there, else the checkout. */
export function stepCwd(step: Step, record: TaskRecord): string {
  return step.in === "worktree" ? (record.taskWorktree?.path ?? "<task worktree>") : record.checkout;
}

/** Why a step that runs in the task worktree cannot start. */
export function worktreeProblem(record: TaskRecord) {
  const state = record.taskWorktreeState();
  if (state === "absent") return { problem: `it runs in the task worktree, and the worktree step has not run` };
  if (state === "present") return null;
  return {
    problem: `it runs in the task worktree, which is no longer at ${record.taskWorktree?.path}`,
    next: "keylight task worktree",
  };
}
