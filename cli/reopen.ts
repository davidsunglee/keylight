// keylight step reopen: a step's recorded session resumed in a further Rex
// pane, outside the run. Nothing about the task's progress changes: the
// session is an ordinary one, with no hooks and no delivery expected, and its
// pane closes when the person quits it.

import type { Config } from "./config";
import { TaskError } from "./errors";
import { stepCwd, stepVars, worktreeProblem } from "./evidence";
import { HARNESSES, isCodexSandbox, type PreparedSession, type SessionRequest, sessionStartupProblem } from "./harness";
import { TaskRecord } from "./record";
import { currentPane, paneLivenessOnce, splitPane } from "./rex";
import { nextLine } from "./say";
import { type Launch, resolveStep, type Settings, type Step } from "./settings";
import { taskSteps } from "./step-progress";
import { paneEnv } from "./supervised";
import { currentRepo, currentTask, taskFolder } from "./task";

const REOPENED =
  "keylight reopened this session for the person after its step was done. It is outside the run, so there is nothing to deliver. They ask:";

type ReopenTarget = Pick<SessionRequest, "step" | "task" | "folder" | "launch">;

/**
 * The command that resumes session `id` for the person, outside the run: an
 * interactive session without keylight's hooks, given `message` first when
 * there is one. Exported for `bun run check:harness`.
 * @public
 */
export function reopenedSession(target: ReopenTarget, id: string, message?: string): PreparedSession {
  const resume = { id, ...(message && { message: `${REOPENED}\n\n${message}` }) };
  return HARNESSES[target.launch.harness].prepare({ ...target, mode: "interactive", resume });
}

/** The pane in which `name`'s recorded session is open now: its runner's, a retained one, or one it was reopened in. */
function openSessionPane(
  record: TaskRecord,
  name: string,
  running: string | undefined,
  alive: (pane: string) => boolean,
): string | undefined {
  const candidates = [
    running,
    record.retained?.step === name ? record.retained.pane : undefined,
    record.reopenedPane(name),
  ];
  return candidates.find((pane) => pane !== undefined && alive(pane));
}

/** Throws when step `name` ran in the task worktree and the worktree is not on disk to resume its session in. */
function checkWorktree(record: TaskRecord, name: string, step: Step) {
  const missing = step.in === "worktree" ? worktreeProblem(record) : null;
  if (!missing) return;
  const why = `${name}'s session cannot reopen: ${missing.problem}.`;
  throw new TaskError(missing.next ? `${why}\n${nextLine(missing.next)}` : why);
}

function launchOf(record: TaskRecord, settings: Settings, name: string, harness: Launch["harness"]): Launch {
  const { launch } = resolveStep(settings, name, record.profile);
  if (launch?.harness === harness) return launch;
  if (harness === "claude") return { harness };
  const profile = settings.profiles[record.profile];
  const wildcard = profile?.["*"]?.permissions;
  const codex = profile?.codex;
  const permissions =
    codex && Object.hasOwn(codex, "permissions") ? codex.permissions : isCodexSandbox(wildcard) ? wildcard : undefined;
  return { harness, permissions };
}

/** Step `name`'s recorded session, and whether the step is open. */
function recordedSession(record: TaskRecord | null, task: string, settings: Settings, name: string) {
  if (!record) return {};
  const step = taskSteps(record, { task, settings }).step(name);
  return { session: step.session(), open: step.status().is === "open" };
}

function checkStartup(prepared: PreparedSession, cwd: string, vars: Record<string, string>) {
  const problem = sessionStartupProblem(prepared, { cwd, env: { ...process.env, ...vars } });
  if (problem) throw new TaskError(problem);
}

/**
 * `keylight step reopen`: resumes a step's recorded session in a pane below
 * the running step's, or to the right of this one when no step is running,
 * with `message` for the session to start from.
 */
export function reopenStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  name: string,
  message: string | undefined,
): number {
  const here = currentPane();
  if (!here) throw new TaskError("keylight step reopen opens a pane beside this one, and this is not a Rex pane.");
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record = TaskRecord.open(folder);
  const { session, open: stepOpen } = recordedSession(record, task, settings, name);
  const step = Object.hasOwn(settings.steps, name) ? settings.steps[name] : undefined;
  if (!record || !session?.id || !step) throw new TaskError(`${task} has no recorded session of "${name}" to reopen.`);

  const alive = paneLivenessOnce();
  // A workflow taken out of the settings once the task finished runs no step, and its steps' sessions still reopen.
  const current = Object.hasOwn(settings.workflows, record.workflow)
    ? record.runningStep(record.resolved(settings))
    : undefined;
  const open = openSessionPane(record, name, current?.name === name ? current.pane : undefined, alive);
  if (open && message)
    throw new TaskError(
      `${name}'s session is already open, in pane ${open}, so the request was not passed on: say it there.`,
    );
  if (open) {
    console.log(`${name}'s session is already open, in pane ${open}.`);
    return 0;
  }
  if (stepOpen)
    throw new TaskError(`${name} is open, and its runner resumes its session.\n${nextLine("keylight step open")}`);
  checkWorktree(record, name, step);

  const running = current && alive(current.pane) ? current.pane : undefined;
  const target = { step: name, task, folder, launch: launchOf(record, settings, name, session.harness) };
  const prepared = reopenedSession(target, session.id, message);
  const vars = { ...stepVars({ task, folder, record }, name), ...prepared.env };
  const env = [...paneEnv(config), ...Object.entries(vars).map(([key, value]) => `${key}=${value}`)];
  const cwd = stepCwd(step, record);
  checkStartup(prepared, cwd, vars);
  const pane = splitPane(running ?? here, {
    side: running ? "below" : "right",
    cwd,
    label: `${task} · ${name} · reopened`,
    focus: true,
    command: ["env", ...env, ...prepared.argv],
  });
  record.recordReopened(name, pane);
  console.log(`Reopened ${name}'s session in pane ${pane}, ${running ? `below pane ${running}` : "on the right"}.`);
  return 0;
}
