// A supervised run: `keylight task run --supervised` in a Rex pane. Every
// session step is an ordinary session there, started with keylight's hooks.
// The session delivers its step with `keylight step deliver`; the runner reads
// that and the hooks from the step's event log, concludes the step, opens the
// next step's pane below its own and exits, so its pane closes. The last step
// has no hand-off: its session stays open until the person quits it.
//
// The task record's runner is the pane whose runner drives the task. Taking
// it is how `keylight step open`, a hand-off and a runner starting up keep a
// second runner from starting while one is live or about to be.

import { join } from "node:path";
import type { Config } from "./config";
import { ConfigError, TaskError } from "./errors";
import { appendEvent, readEvents, resetEvents } from "./events";
import { missingEvidence, stepCwd } from "./evidence";
import { HARNESS_HOME_VARS, type StartedSession, startSession, stepHarness } from "./harness";
import { type Runner, type StepRecord, TaskRecord } from "./record";
import { currentPane, isPaneAlive, splitPane } from "./rex";
import type { Outcome, RunContext, RunMode, SessionRun } from "./run";
import { nextLine } from "./say";
import { loadSettings, type Settings } from "./settings";
import { currentRepo, currentTask, taskFolder } from "./task";
import { deriveStepState, scaled, trackStep } from "./track";

const ENTRY = join(import.meta.dir, "keylight.ts");

const DELIVER =
  "When the skill's work is finished, run `keylight step deliver` as your last act. If it refuses, put right what it reports and run it again.";
const CARRY_ON = "keylight restarted the runner this session reports to. Carry on with the step from where it stopped.";

/** How long a claim on the runner waits for the pane it opened to take it, before it counts as abandoned. */
const CLAIM_ABANDONED_MS = 30_000;

/**
 * Whether a runner's pane is live, Rex asked before the record's lock is taken:
 * a Rex call can outlast the age at which a lock counts as abandoned. A pane
 * that took the runner after `record` was read has just started, so is live.
 */
function paneLiveness(record: TaskRecord): (pane: string) => boolean {
  const seen = record.runner?.pane;
  const seenAlive = seen !== undefined && isPaneAlive(seen);
  return (pane) => pane !== seen || seenAlive;
}

/** Why the task's runner is taken for `own` (a runner's pane, or undefined for one about to be opened). */
function runnerTaken(own: string | undefined, alive: (pane: string) => boolean) {
  return (runner: Runner | undefined): string | null => {
    if (!runner) return null;
    if (runner.pane)
      return runner.pane !== own && alive(runner.pane) ? `its runner is live in pane ${runner.pane}` : null;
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
 * The runner for the next step, in the checkout and with the CLI and harness
 * configuration of this one: a Rex pane starts from the login environment.
 */
function runnerCommand(task: string, config: Config, range: HandedRange | undefined): string[] {
  const homes = HARNESS_HOME_VARS.filter((name) => process.env[name]).map((name) => `${name}=${process.env[name]}`);
  return [
    "env",
    `PATH=${process.env.PATH ?? ""}`,
    `KEYLIGHT_ROOT=${config.root}`,
    `KEYLIGHT_PORT=${config.port}`,
    `KEYLIGHT_CONFIG=${config.configDir}`,
    `KEYLIGHT_PUBLIC_URL=${config.publicUrl ?? ""}`,
    ...homes,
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
  task: string;
  config: Config;
  record: TaskRecord;
}

/** Splits a pane running the runner for `step`, and gives `claim` that pane. */
function openStepPane(
  { task, config, record }: PaneTarget,
  claim: Runner,
  step: string,
  { side, focus, range }: { side: "right" | "below"; focus: boolean; range?: HandedRange },
) {
  const pane = splitPane(currentPane()!, {
    side,
    cwd: record.checkout,
    label: `${task} · ${step}`,
    focus,
    command: runnerCommand(task, config, range),
  });
  record.settleClaim(claim, pane);
}

/** `keylight step open`: opens the pane for the first step not done, to the right of this one. */
export function openFirstStep(config: Config, settings: Settings, named: string | undefined): number {
  if (!currentPane()) {
    throw new TaskError(`keylight step open opens a pane beside this one, and this is not a Rex pane.
${nextLine("keylight task run")}`);
  }
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const record = TaskRecord.openOrCreate(taskFolder(repo, config, task), { checkout: repo.checkout }, settings);
  const next = record.resolved(settings).steps.find(({ name }) => !record.isDone(name));
  if (!next) {
    console.log(`Every step of ${record.workflow} is done for ${task}.`);
    return 0;
  }
  const taken = runnerTaken(undefined, paneLiveness(record));
  const claim = record.takeRunner(undefined, (runner) => {
    const why = taken(runner);
    return why && `${task} is already running: ${why}.`;
  });
  try {
    openStepPane({ task, config, record }, claim, next.name, {
      side: "right",
      focus: next.step.mode === "interactive",
    });
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    record.recordStop(`${next.name} could not start: no pane could be opened: ${err.message}`);
    throw new TaskError(`no pane could be opened for ${next.name}: ${err.message}\n${nextLine("keylight step open")}`);
  }
  console.log(`Opened ${next.name} in a pane on the right.`);
  return 0;
}

/** `keylight step deliver`, run by a supervised session as its last act. Refused while the evidence is missing. */
export function deliverStep(settings: Settings, env: Record<string, string | undefined>): number {
  const { KEYLIGHT_TASK: task, KEYLIGHT_TASK_FOLDER: folder, KEYLIGHT_STEP: name } = env;
  const harness = stepHarness(env);
  const record = folder ? TaskRecord.open(folder) : null;
  if (!task || !folder || !name || !harness || !record) {
    throw new TaskError("keylight step deliver is run by a supervised step's session, as its last act.");
  }
  const step = record.resolved(settings).steps.find((s) => s.name === name)?.step;
  if (!step) throw new TaskError(`"${name}" is not a step of the ${record.workflow} workflow.`);
  const problem = missingEvidence(name, step, { task, folder, settings, record }, stepCwd(step, record));
  if (problem) throw new TaskError(`${name} is not finished: ${problem}. Put that right, then deliver it again.`);
  appendEvent(folder, name, { event: "delivery", session: harness.sessionId(env) });
  const then =
    step.mode === "headless"
      ? "keylight concludes it once this turn ends."
      : "Once this turn ends, it waits for the person to confirm it.";
  console.log(`${name} is delivered. ${then}`);
  return 0;
}

/**
 * Concludes a finished autonomous step. A done step that has a next one ends
 * its session for the hand-off; the run's last keeps it open until the person
 * quits it, since follow-up work happens there.
 */
async function finish(run: SessionRun, child: StartedSession | undefined): Promise<Outcome> {
  const outcome = run.conclude({ outcome: "done" });
  if (outcome === "done" && run.next === undefined) await child?.exited;
  else await child?.end();
  return outcome;
}

/**
 * Whether the runner this one replaces died after the session it resumes had
 * finished the open step, so the step concludes without a second launch. One
 * that stopped at a problem relaunches.
 */
function finishedBefore({ name, step, session, ctx }: SessionRun, previous: StepRecord | undefined): boolean {
  if (previous?.status !== "open" || previous.state?.is === "problem") return false;
  const replayed = deriveStepState(readEvents(ctx.folder, name), step);
  return replayed.conclude && replayed.session === session.id;
}

/**
 * Why the next pane's runner would fail before it could record a stop: it
 * reads the settings again, which may have been edited during this step.
 */
function settingsProblem(ctx: RunContext): string | null {
  try {
    const { workflows } = loadSettings(ctx.config.configDir);
    return workflows[ctx.record.workflow] ? null : `the settings no longer define the ${ctx.record.workflow} workflow`;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return `the settings cannot be read: ${err.message}`;
  }
}

/** Opens the pane for `next` below this one, or returns why none could be. */
function openNextPane(ctx: RunContext, next: string, until: string): string | null {
  // Claimed before the split, so the new pane's runner can take the task even if it starts before the split returns.
  const claim = ctx.record.takeRunner(undefined, () => null);
  try {
    openStepPane(ctx, claim, next, { side: "below", focus: false, range: { from: next, until } });
    return null;
  } catch (err) {
    if (!(err instanceof TaskError)) throw err;
    return `no pane could be opened: ${err.message}`;
  }
}

async function runSession(run: SessionRun): Promise<Outcome> {
  const { name, step, launch, session, ctx } = run;
  const { record, folder } = ctx;
  const previous = record.step(name);
  record.openStep(name, { harness: launch.harness, id: session.id });
  if (!run.resumed) resetEvents(folder, name);
  else if (finishedBefore(run, previous)) return finish(run, undefined);
  appendEvent(folder, name, { event: "launch", session: session.id, prompted: true });
  record.recordState(name, { is: "working" });
  const child = startSession(session, { cwd: run.cwd, env: run.env });
  let running = true;
  void child.exited.then((code) => {
    running = false;
    appendEvent(folder, name, { event: "exit", session: record.step(name)?.session?.id, code });
  });
  const tracked = await trackStep(folder, name, step, record);
  if (tracked.state.is === "problem") {
    if (running) await child.end();
    return { problem: tracked.state.problem };
  }
  return finish(run, running ? child : undefined);
}

export const supervisedRun: RunMode = {
  begin(ctx: RunContext) {
    const pane = currentPane();
    if (!pane || !(process.stdin.isTTY && process.stdout.isTTY)) {
      throw new TaskError(`--supervised runs in a Rex pane with a terminal.\n${nextLine("keylight step open")}`);
    }
    const taken = runnerTaken(pane, paneLiveness(ctx.record));
    ctx.record.takeRunner(pane, (runner) => {
      const why = taken(runner);
      return why && `${ctx.task} is already running: ${why}.`;
    });
  },
  recovery: "keylight step open",
  resumes: () => true,
  request(request, step) {
    if (request.start) {
      return { ...request, supervised: true, start: { ...request.start, parts: [...request.start.parts, DELIVER] } };
    }
    const message = [request.resume.message, step.mode === "headless" && CARRY_ON, DELIVER]
      .filter(Boolean)
      .join("\n\n");
    return { ...request, supervised: true, resume: { ...request.resume, message } };
  },
  runSession,
  async afterStep(ctx, next, until) {
    const problem = settingsProblem(ctx) ?? openNextPane(ctx, next, until);
    if (!problem) return "handed-off";
    ctx.record.recordStop(`${next} could not start: ${problem}`);
    return { problem, next: "keylight step open" };
  },
  stopped(ctx, step, problem) {
    if (step && ctx.record.step(step)?.status === "open") ctx.record.recordState(step, { is: "problem", problem });
    else ctx.record.recordStop(step ? `${step} could not start: ${problem}` : problem);
  },
};
