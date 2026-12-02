// `keylight task status`: the task's facts as YAML, one form for the
// supervisor and for a person. Every fact has a name, and no field holds two.

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { phaseProgress } from "../core/documents";
import type { Config } from "./config";
import { findDocument } from "./documents";
import { TaskError } from "./errors";
import { HARNESSES } from "./harness";
import { TaskRecord } from "./record";
import { paneLivenessOnce } from "./rex";
import type { ResolvedStep, ResolvedWorkflow, Settings, Step } from "./settings";
import { currentRepo, currentTask, taskFolder } from "./task";
import { taskCondition } from "./wait";

interface PaneFacts {
  id: string;
  /** Absent when Rex cannot say. */
  alive?: boolean;
}

interface StepFacts {
  step: string;
  status: "done" | "open" | "not started";
  state?: string;
  problem?: string;
  pane?: PaneFacts;
  document?: string;
  phases?: string;
  /** How a step not yet started will launch. */
  launch?: string;
  note?: string;
}

interface TaskFacts {
  task: string;
  workflow: string;
  profile: string;
  supervisor?: PaneFacts;
  worktree?: { path: string; removed?: true };
  folder: string;
  needs?: string;
  /** Why a supervised run could not start a step, until a runner takes the task again. */
  stopped?: string;
  steps: StepFacts[];
  /** What in the settings keeps a step from launching. */
  problems?: string[];
  /** Commands that carry the task on. */
  next?: string[];
}

function documentFacts(step: Step, folder: string, settings: Settings): Pick<StepFacts, "document" | "phases"> {
  const kind = step.produces ?? step.phases;
  const document = kind ? findDocument(folder, kind, settings) : null;
  if (!document) return {};
  if (!step.phases) return { document };
  const { total, done } = phaseProgress(readFileSync(join(folder, document), "utf8"));
  return total ? { document, phases: `${done} of ${total} done` } : { document };
}

/** How a step will launch: prepared and not run, so it says exactly what the run will start. */
function launchLabel({ name, step, launch }: ResolvedStep, folder: string): string | undefined {
  if (step.code) return "code";
  if (!launch) return undefined;
  const request = { step: name, task: "", folder, mode: step.mode!, launch };
  return HARNESSES[launch.harness].prepare({ ...request, start: { skill: step.skill!, parts: [] } }).label;
}

type Liveness = (pane: string) => boolean | undefined;

const paneFacts = (id: string, alive: Liveness): PaneFacts => {
  const known = alive(id);
  return known === undefined ? { id } : { id, alive: known };
};

/**
 * A step's facts. The runner's pane belongs only to `current`, the first step
 * not done: a later step may be open from a run the person started.
 */
function stepFacts(resolved: ResolvedStep, current: boolean, record: TaskRecord, settings: Settings, alive: Liveness) {
  const { name, step } = resolved;
  const recorded = record.step(name);
  const facts: StepFacts = { step: name, status: recorded?.status ?? "not started" };
  const state = recorded?.status === "open" ? recorded.state : undefined;
  if (state) facts.state = state.is;
  if (state?.is === "problem") facts.problem = state.problem;
  const pane = current && recorded?.status === "open" ? record.runner?.pane : undefined;
  if (pane) facts.pane = paneFacts(pane, alive);
  if (recorded) Object.assign(facts, documentFacts(step, record.folder, settings));
  else facts.launch = launchLabel(resolved, record.folder);
  const note = recorded?.status === "done" ? undefined : record.note(name);
  if (note) facts.note = note;
  return facts;
}

function worktreeStillNeeded(record: TaskRecord, workflow: ResolvedWorkflow): boolean {
  return workflow.steps.some(({ name, step }) => !record.isDone(name) && step.in === "worktree");
}

/**
 * Rex's word on each pane, or undefined once Rex cannot say: what the task
 * record and documents show is printed whether or not Rex answers.
 */
function askRex(): { alive: Liveness; unanswered: () => string | undefined } {
  const asked = paneLivenessOnce();
  let unanswered: string | undefined;
  const alive = (pane: string) => {
    if (unanswered) return undefined;
    try {
      return asked(pane);
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      unanswered = err.message;
      return undefined;
    }
  };
  return { alive, unanswered: () => unanswered };
}

/** The task's facts, from its record and the settings, with Rex asked whether its panes are alive. */
function taskFacts(task: string, record: TaskRecord, settings: Settings): TaskFacts {
  const { alive, unanswered } = askRex();
  const workflow = record.resolved(settings);
  const supervisor = record.supervisor?.pane;
  const worktreeState = record.taskWorktreeState();
  const found = taskCondition(task, record, workflow, settings, (pane) => alive(pane) ?? true);
  const unknown = unanswered();
  const condition = unknown ? null : found;
  const current = record.nextStep(workflow)?.name;
  const steps = workflow.steps.map((resolved) =>
    stepFacts(resolved, resolved.name === current, record, settings, alive),
  );
  const problems = [
    ...new Set(workflow.steps.filter(({ name }) => !record.step(name)).flatMap(({ problem }) => problem ?? [])),
  ];
  const next = [
    ...(condition?.next ? [condition.next] : []),
    ...(worktreeState === "removed" && worktreeStillNeeded(record, workflow) ? ["keylight task worktree"] : []),
    ...(problems.length && workflow.unknownProfile ? [`keylight task run --profile ${settings.profile}`] : []),
  ];
  return {
    task,
    workflow: record.workflow,
    profile: record.profile,
    ...(supervisor && { supervisor: paneFacts(supervisor, alive) }),
    ...(record.taskWorktree && {
      worktree: { path: record.taskWorktree.path, ...(worktreeState === "removed" && { removed: true as const }) },
    }),
    folder: relative(process.cwd(), record.folder) || ".",
    needs: unknown ? `unknown: ${unknown}.` : (condition?.line ?? "a runner is opening the next step's pane."),
    ...(record.stopped && { stopped: record.stopped }),
    steps,
    ...(problems.length && { problems }),
    ...(next.length && { next }),
  };
}

const printFacts = (facts: object) => console.log(Bun.YAML.stringify(facts, null, 2).trimEnd());

export function printStatus(config: Config, settings: Settings, named: string | undefined): number {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const record = TaskRecord.open(taskFolder(repo, config, task));
  if (!record) printFacts({ task, started: false, next: ["keylight task run [--workflow NAME]"] });
  else printFacts(taskFacts(task, record, settings));
  return 0;
}
