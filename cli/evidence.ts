// What a step should leave behind, and the environment a step's session and
// its check run with. The runner checks evidence when it concludes a step;
// `keylight step deliver` checks the same evidence earlier, for the session
// that delivered.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { phaseProgress } from "../core/documents";
import { findDocument } from "./documents";
import type { TaskRecord } from "./record";
import { REX_SESSION_VARS } from "./rex";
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

/** The runner's environment for a step's session or check, without what would point either at the runner's pane. */
export function stepEnv(
  ctx: Pick<EvidenceContext, "task" | "folder" | "record">,
  name?: string,
): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    ([key]) => !REX_SESSION_VARS.includes(key) && key !== "KEYLIGHT_STEP_OCCURRENCE" && key !== "KEYLIGHT_STEP_LAUNCH",
  );
  return { ...(Object.fromEntries(inherited) as Record<string, string>), ...stepVars(ctx, name) };
}

/** What step `name` should have left behind. Returns the problem, or null when it is all there. */
export function missingEvidence(name: string, step: Step, ctx: EvidenceContext, cwd: string): string | null {
  if (step.produces && !findDocument(ctx.folder, step.produces, ctx.settings)) {
    return `no ${step.produces} document was written to the task folder`;
  }
  if (step.phases) {
    const doc = findDocument(ctx.folder, step.phases, ctx.settings);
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
  return null;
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
