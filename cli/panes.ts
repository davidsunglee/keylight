// The task record's runner is the pane whose runner drives the task. Taking
// it is how `keylight step open`, a hand-off and a runner starting up keep a
// second runner from starting while one is live or about to be; a runner
// gives it up as it exits, unless it handed the task on. Its supervisor is
// the pane of the session the person talks to about the task: `keylight step
// open` makes the pane it runs in the supervisor, and the person's answers
// reach the runner through the record.

import { join } from "node:path";
import type { Config } from "./config";
import { ConfigError, TaskError } from "./errors";
import { currentSession, HARNESS_HOME_VARS } from "./harness";
import { type Retained, type Runner, TaskRecord } from "./record";
import { currentPane, isPaneAlive, splitPane } from "./rex";
import type { RunContext } from "./run";
import { nextLine } from "./say";
import { type ResolvedStep, type ResolvedWorkflow, resolveWorkflow, type Settings } from "./settings";
import { scaled } from "./step-progress";
import { currentRepo, currentTask, type Repo, taskFolder } from "./task";

const ENTRY = join(import.meta.dir, "keylight.ts");

/** How long a claim on the runner waits for the pane it opened to take it, before it counts as abandoned. */
const CLAIM_ABANDONED_MS = 30_000;

/**
 * Whether a pane the record names is live, Rex asked about `seen` before the
 * record's lock is taken: every other writer of the task waits while the lock
 * is held, so no call to Rex runs under it. A pane recorded after `seen` was
 * read has just taken its place, so is live.
 */
function paneLiveness(seen: string | undefined): (pane: string) => boolean {
  const seenAlive = seen !== undefined && isPaneAlive(seen);
  return (pane) => pane !== seen || seenAlive;
}

/**
 * Why the task's runner is taken for `own` (a runner's pane, or undefined for
 * one about to be opened). A runner that only keeps a done step's session
 * open does not hold it.
 */
export function runnerTaken(own: string | undefined, alive: (pane: string) => boolean) {
  return (runner: Runner | undefined, retained: Retained | undefined): string | null => {
    if (!runner) return null;
    if (runner.pane)
      return runner.pane !== own && runner.pane !== retained?.pane && alive(runner.pane)
        ? `its runner is live in pane ${runner.pane}`
        : null;
    const fresh = Date.now() - Date.parse(runner.since) < scaled(CLAIM_ABANDONED_MS);
    return fresh && !own ? "a pane is being opened for its next step" : null;
  };
}

/** The rest of a run handed to the next pane: from its next step through the run's last. */
interface HandedRange {
  from: string;
  until: string;
}

/**
 * The variables that give a program in a new pane the CLI and harness
 * configuration of this process, as `env` arguments: a Rex pane starts from
 * the login environment.
 */
export function paneEnv(config: Config): string[] {
  const homes = HARNESS_HOME_VARS.filter((name) => process.env[name]).map((name) => `${name}=${process.env[name]}`);
  return [
    `PATH=${process.env.PATH ?? ""}`,
    `KEYLIGHT_ROOT=${config.root}`,
    `KEYLIGHT_PORT=${config.port}`,
    `KEYLIGHT_CONFIG=${config.configDir}`,
    `KEYLIGHT_PUBLIC_URL=${config.publicUrl ?? ""}`,
    ...homes,
  ];
}

/** The runner for the next step, in the checkout and with the configuration of this one. */
function runnerCommand(task: string, config: Config, range: HandedRange | undefined): string[] {
  return [
    "env",
    ...paneEnv(config),
    ...(process.env.REX_SERVER ? [`REX_SERVER=${process.env.REX_SERVER}`] : []),
    process.execPath,
    ENTRY,
    "task",
    "run",
    "--task",
    task,
    "--supervised",
    ...(range ? ["--from", range.from, "--until", range.until] : []),
  ];
}

interface PaneTarget {
  repo: Repo;
  task: string;
  config: Config;
  record: TaskRecord;
}

interface PanePlace {
  side: "right" | "below";
  focus: boolean;
  /** The pane to split; without one, this process's own. */
  anchor?: string;
  range?: HandedRange;
}

/** Splits a pane running the runner for `step`, and gives `claim` that pane. */
function openStepPane(
  { repo, task, config, record }: PaneTarget,
  claim: Runner,
  step: string,
  { side, focus, anchor = currentPane()!, range }: PanePlace,
) {
  const pane = splitPane(anchor, {
    side,
    cwd: repo.checkout,
    label: `${task} · ${step}`,
    focus,
    command: runnerCommand(task, config, range),
  });
  record.settleClaim(claim, pane);
}

/**
 * Makes `pane` the task's supervisor. Refused while another live pane
 * supervises it, unless the person takes the task over.
 */
function supervise(record: TaskRecord, task: string, pane: string, takeOver: boolean) {
  const seen = record.supervisor?.pane;
  const alive = paneLiveness(seen === pane ? undefined : seen);
  record.recordSupervisor(
    pane,
    (supervisor) =>
      supervisor && supervisor.pane !== pane && !takeOver && alive(supervisor.pane)
        ? `${task} is supervised from pane ${supervisor.pane}.\n${nextLine("keylight step open --take-over")}`
        : null,
    currentSession(process.env)?.key,
  );
}

/**
 * Claims the runner's place for a pane about to be opened, or returns
 * undefined while a live runner drives the task, which this pane then only
 * supervises. A move to another workflow or profile is refused then.
 */
function claimRunner(record: TaskRecord, task: string, target: ResolvedWorkflow): Runner | undefined {
  const taken = runnerTaken(undefined, paneLiveness(record.runner?.pane));
  try {
    return record.takeRunner(undefined, taken);
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    const running = `${task} is already running: ${err.message}`;
    if (target.workflow !== record.workflow)
      throw new TaskError(`${running}, so it stays on the ${record.workflow} workflow. This pane supervises it.`);
    if (target.profile !== record.profile)
      throw new TaskError(`${running}, so it keeps the ${record.profile} profile. This pane supervises it.`);
    console.log(`${running}. This pane supervises it.`);
    return undefined;
  }
}

/**
 * Opens the pane for `next` to the right of the supervisor's, or below the
 * pane of a retained session while it is live, which closes once the new
 * step's runner opens it.
 */
function openFromSupervisor(target: PaneTarget, claim: Runner, next: ResolvedStep, supervisor: string) {
  const { record } = target;
  let retained: Retained | undefined;
  try {
    retained = record.retained && isPaneAlive(record.retained.pane) ? record.retained : undefined;
    openStepPane(target, claim, next.name, {
      side: retained ? "below" : "right",
      anchor: retained?.pane ?? supervisor,
      focus: next.step.mode === "interactive",
    });
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    record.recordStop(`${next.name} could not start: no pane could be opened: ${err.message}`);
    throw new TaskError(`no pane could be opened for ${next.name}: ${err.message}\n${nextLine("keylight step open")}`);
  }
  console.log(
    retained
      ? `Opened ${next.name} below ${retained.step}, whose session closes once ${next.name} starts.`
      : `Opened ${next.name} in a pane on the right.`,
  );
}

export interface OpenRequest {
  /** Supervise the task even while another live pane supervises it. */
  takeOver?: boolean;
  /** Continue the task on this workflow, its done steps kept. */
  workflow?: string;
  profile?: string;
}

/**
 * `keylight step open`: makes this pane the task's supervisor and opens the
 * pane for the step to resume or start, or attaches to the runner already
 * driving the task.
 */
export function openFirstStep(
  config: Config,
  settings: Settings,
  named: string | undefined,
  { takeOver = false, workflow, profile }: OpenRequest = {},
): number {
  const pane = currentPane();
  if (!pane) {
    throw new TaskError(`keylight step open opens a pane beside this one, and this is not a Rex pane.
${nextLine("keylight task run")}`);
  }
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  const record =
    TaskRecord.open(folder) ??
    TaskRecord.openOrCreate(folder, { checkout: repo.checkout, workflow, profile }, settings);
  const target = resolveWorkflow(settings, workflow ?? record.workflow, profile ?? record.profile);
  if (profile && target.unknownProfile) throw new ConfigError(target.unknownProfile);
  supervise(record, task, pane, takeOver);
  const finished = () => {
    console.log(`Every step of ${target.workflow} is done for ${task}.`);
    return 0;
  };
  if (!record.supervisedStep(target)) return finished();
  const claim = claimRunner(record, task, target);
  if (!claim) return 0;
  // The claim read the record afresh: a step can finish while Rex is asked whether its runner's pane is live.
  const next = record.supervisedStep(target);
  if (!next) {
    record.settleClaim(claim, undefined);
    return finished();
  }
  const changeWorkflow = target.workflow !== record.workflow;
  const changeProfile = target.profile !== record.profile;
  if (changeWorkflow || changeProfile) {
    record.retarget({ workflow, profile }, settings);
    if (changeWorkflow) console.log(`${task} continues on the ${target.workflow} workflow, its done steps kept.`);
    if (changeProfile) console.log(`${task} now uses the ${target.profile} profile.`);
  }
  openFromSupervisor({ repo, task, config, record }, claim, next, pane);
  return 0;
}

/** Opens the pane for `next` below this one, or returns why none could be. */
function openNextPane(ctx: RunContext, next: string, until: string, focus: boolean): string | null {
  // Claimed before the split, so the new pane's runner can take the task even if it starts before the split returns.
  const claim = ctx.record.takeRunner(undefined, () => null);
  try {
    openStepPane(ctx, claim, next, { side: "below", focus, range: { from: next, until } });
    return null;
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    return `no pane could be opened: ${err.message}`;
  }
}

/**
 * Whether the person's answer ended the session step concluded last at or
 * before `ended`. Found by when it concluded rather than by position: a
 * continued workflow skips done steps that may lie between it and `ended`.
 */
function endedByPerson(ctx: RunContext, ended: string): boolean {
  const { steps } = ctx.workflow;
  const concluded = steps.slice(0, steps.findIndex(({ name }) => name === ended) + 1).flatMap(({ name, step }) => {
    const status = step.skill ? ctx.steps.step(name).status() : undefined;
    return status?.is === "done" ? [status] : [];
  });
  const last = concluded.reduce<(typeof concluded)[number] | undefined>(
    (latest, status) => (latest && latest.changedAt > status.changedAt ? latest : status),
    undefined,
  );
  return last?.confirmed === "done";
}

export function takeRunnerPane(ctx: RunContext) {
  const pane = currentPane();
  if (!pane || !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new TaskError(`--supervised runs in a Rex pane with a terminal.\n${nextLine("keylight step open")}`);
  }
  const taken = runnerTaken(pane, paneLiveness(ctx.record.runner?.pane));
  ctx.record.takeRunner(pane, (runner, retained) => {
    const why = taken(runner, retained);
    return why && `${ctx.task} is already running: ${why}.`;
  });
  return () => ctx.record.releaseRunner(pane);
}

export function handOff(ctx: RunContext, ended: string, next: string, until: string) {
  const interactive = ctx.workflow.steps.find(({ name }) => name === next)?.step.mode === "interactive";
  return openNextPane(ctx, next, until, interactive && endedByPerson(ctx, ended));
}
