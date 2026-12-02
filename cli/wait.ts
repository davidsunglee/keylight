// What a task needs from its supervisor, and `keylight task wait`, which the
// supervisor keeps running in the background. The wait reports a condition
// once: the task record keeps the last one reported, so a wait that returns
// and is started again reports only what is new, and a new supervisor hears
// where the task stands.

import type { Config } from "./config";
import { findDocument } from "./documents";
import { TaskError } from "./errors";
import { currentSession } from "./harness";
import { type StepState, TaskRecord } from "./record";
import { currentPane, paneLivenessOnce } from "./rex";
import { nextLine } from "./say";
import type { ResolvedStep, ResolvedWorkflow, Settings, Step } from "./settings";
import { runnerTaken } from "./supervised";
import { currentRepo, currentTask, taskFolder } from "./task";
import { PASS_INTERVAL_MS, scaled } from "./track";

/** How soon after a release the runner has passed over the step again, with room for a slow pass. */
const RELEASE_SEEN_WITHIN_MS = 4 * PASS_INTERVAL_MS;

export interface Condition {
  /** Names the condition: what the record keeps once it is reported. */
  key: string;
  line: string;
  /** The command that carries the task on, when it waits on the person. */
  next?: string;
}

function openStepCondition({ name, step }: ResolvedStep, record: TaskRecord, settings: Settings, pane: string) {
  const { state = { is: "working" }, releasedAt = "" } = record.step(name) ?? {};
  const key = `${name}:${state.is}`;
  if (state.is === "problem")
    return { key, line: `${name} stopped at a problem: ${state.problem}.`, next: "keylight step open" };
  if (state.is === "delivered") {
    const kind = step.produces ?? step.phases;
    const document = kind ? findDocument(record.folder, kind, settings) : null;
    return {
      // Each delivery is news, including one made again after the person sent the last back.
      key: `${key}:${state.at}`,
      line: `${name} is delivered and awaits the person's confirmation${document ? `: ${document}` : ""}.`,
      next: "keylight step answer <done | done-stop | open>",
    };
  }
  return { key: key + occurrence(state, releasedAt), ...sessionCondition(name, step, state, pane) };
}

/**
 * Tells a held, stalled or asking state from the one the supervisor last heard
 * of. A hold or stall comes back only once the person has handed the step
 * back, so the last release names it; a held step that delivers is news too,
 * being ready to hand back. Each permission request has its own fingerprint.
 */
function occurrence(state: StepState, releasedAt: string): string {
  if (state.is === "held") return `${state.delivered ? ":delivered" : ""}:${releasedAt}`;
  if (state.is === "stalled") return `:${releasedAt}`;
  if (state.is === "permission") return `:${state.request}`;
  return "";
}

/** What an open step's live session needs from the person, if anything, while it is neither delivered nor stopped. */
function sessionCondition(name: string, step: Step, state: StepState, pane: string): Omit<Condition, "key"> {
  switch (state.is) {
    case "held":
      return {
        line: `${name} is held in pane ${pane}: the person typed into it, so it waits for them to hand it back${state.delivered ? ", and it has delivered" : ""}.`,
        next: "keylight step release",
      };
    case "stalled":
      return {
        line: `${name} stalled in pane ${pane}: its session stopped without delivering. The person can carry it on there, or say it is done.`,
        next: "keylight step answer done",
      };
    case "not-started":
      return {
        line: `${name} has not started in pane ${pane}: no hook has reported from its session. Its harness may be asking there to trust keylight's hooks.`,
      };
    case "permission":
      return { line: `${name} waits at a permission prompt in pane ${pane}.` };
  }
  const line =
    step.mode === "interactive"
      ? `${name} is open in pane ${pane} for the person to work in.`
      : `${name} is working in pane ${pane}.`;
  return { line };
}

/**
 * What the task needs now, worked out from its record, its workflow as
 * resolved, and whether its runner's pane is alive. Null while a runner is
 * opening a step's pane, or starting in it and yet to open the step again, so
 * a hand-off is never reported as a stop and a replaced runner's last state is
 * not reported as the new one's. A stop recorded since a runner last took the
 * task is the latest word on it.
 */
export function taskCondition(
  task: string,
  record: TaskRecord,
  workflow: ResolvedWorkflow,
  settings: Settings,
  alive: (pane: string) => boolean,
): Condition | null {
  const current = record.nextStep(workflow);
  if (!current)
    return { key: `finished:${record.workflow}`, line: `${task}: the ${record.workflow} workflow is finished.` };
  const { name } = current;
  const open = record.step(name)?.status === "open" ? record.step(name) : undefined;
  const running = record.runningStep(workflow);
  if (open && running && alive(running.pane))
    return open.changedAt < running.since ? null : openStepCondition(current, record, settings, running.pane);
  if (runnerTaken(undefined, alive)(record.runner, record.retained)) return null;
  const why = record.stopped;
  if (open?.state?.is === "problem" && !why) return openStepCondition(current, record, settings, "");
  if (open && !why)
    return {
      key: `${name}:no-pane`,
      line: `${name} is open, and no runner is running it.`,
      next: "keylight step open",
    };
  return {
    key: `stopped-before:${name}`,
    line: `Stopped before ${name}${why ? `: ${why}` : ""}.`,
    next: "keylight step open",
  };
}

/**
 * A step that picks up again after a condition the supervisor heard about, or
 * an interactive session idle in its pane as it ordinarily is: no news for the
 * supervisor.
 */
function resumesTold(key: string, told: string | undefined): boolean {
  const [step, state] = key.split(":");
  return (state === "working" || state === "waiting") && told?.split(":")[0] === step;
}

/**
 * A hold or stall the runner recorded before the person's release stands in
 * the record until the runner's next pass lifts it. Reporting it then would
 * tell the supervisor the step waits for the person who just handed it back.
 */
function releaseUnseen(record: TaskRecord, key: string): boolean {
  const [name = "", state] = key.split(":");
  if (state !== "held" && state !== "stalled") return false;
  const releasedAt = Date.parse(record.step(name)?.releasedAt ?? "");
  return Date.now() - releasedAt < scaled(RELEASE_SEEN_WITHIN_MS);
}

function notSupervising(task: string, supervisor: string | undefined): TaskError {
  return supervisor
    ? new TaskError(`${task} is supervised from pane ${supervisor}.`)
    : new TaskError(`this pane does not supervise ${task}.\n${nextLine("keylight step open")}`);
}

/** Prints the condition and wakes the supervisor's session; it counts as reported once that worked. */
function report(record: TaskRecord, task: string, pane: string, condition: Condition): number {
  const text = [condition.line, ...(condition.next ? [nextLine(condition.next)] : [])].join("\n");
  console.log(text);
  const session = currentSession(process.env);
  const failed = session?.harness.wake(session.id, `keylight task wait: ${text}`);
  if (failed) {
    console.error(`keylight: could not wake this session: ${failed}. The next keylight task wait reports it again.`);
    return 1;
  }
  if (!record.recordTold(pane, condition.key))
    throw notSupervising(task, TaskRecord.open(record.folder)?.supervisor?.pane);
  return 0;
}

/** One look at the task: the exit status once something new was reported, or null to look again. */
function lookOnce(folder: string, task: string, pane: string, settings: Settings): number | null {
  const record = TaskRecord.open(folder);
  const supervisor = record?.supervisor;
  if (!record || supervisor?.pane !== pane) throw notSupervising(task, supervisor?.pane);
  const condition = taskCondition(task, record, record.resolved(settings), settings, paneLivenessOnce());
  // A runner that concludes its step and exits while Rex is asked would otherwise look like one that died.
  if (!condition || condition.key === supervisor.told || record.changedSince()) return null;
  if (releaseUnseen(record, condition.key)) return null;
  if (!resumesTold(condition.key, supervisor.told)) return report(record, task, pane, condition);
  record.recordTold(pane, condition.key);
  return null;
}

/**
 * `keylight task wait`: blocks until the task needs something its supervisor
 * has not been told, prints it and wakes the supervisor's session. Exits when
 * this pane stops supervising the task.
 */
export async function waitForTask(config: Config, settings: Settings, named: string | undefined): Promise<number> {
  const pane = currentPane();
  if (!pane)
    throw new TaskError(`keylight task wait reports to the supervisor's Rex pane, and this is not a Rex pane.`);
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  for (;;) {
    const reported = lookOnce(folder, task, pane, settings);
    if (reported !== null) return reported;
    await Bun.sleep(scaled(PASS_INTERVAL_MS));
  }
}
