// The CLI states facts as YAML so a person and the supervisor read the same output.

import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { phaseProgress } from "../core/documents";
import { splitFrontmatter } from "../core/frontmatter";
import type { Config } from "./config";
import { documentsIn, stepDocument } from "./documents";
import { ConfigError, TaskError } from "./errors";
import { HARNESSES } from "./harness";
import { documentedSteps, TaskRecord } from "./record";
import { paneLivenessOnce } from "./rex";
import { type ResolvedStep, type ResolvedWorkflow, resolveWorkflow, type Settings, type Step } from "./settings";
import { type TaskStep, taskSteps } from "./step-progress";
import { currentRepo, currentTask, type StoredTask, storedTasks, taskFolder } from "./task";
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
  /** The notes kept for the step that no session has taken, oldest first, a done step's included. */
  notes?: string[];
  /** The current review of each boundary the step started, with its round and where that round stands. */
  reviews?: ReturnType<TaskStep["facts"]>["reviews"];
  tells?: ReturnType<TaskStep["facts"]>["tells"];
  freshAnswer?: true;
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

function documentFacts(
  step: Step,
  folder: string,
  find: ReturnType<typeof documentsIn>,
): Pick<StepFacts, "document" | "phases"> {
  const document = stepDocument(step, find);
  if (!document) return {};
  if (!step.phases) return { document };
  const { total, done } = phaseProgress(readFileSync(join(folder, document), "utf8"));
  return total ? { document, phases: `${done} of ${total} done` } : { document };
}

export function previewLaunch({ name, step, launch }: ResolvedStep, folder: string) {
  if (!launch) return undefined;
  const request = { step: name, task: "", folder, mode: step.mode!, launch };
  return HARNESSES[launch.harness].prepare({ ...request, start: { skill: step.skill!, parts: [] } });
}

/** Why a session step cannot launch under its profile, from the settings or its harness. */
export function stepLaunchProblem(
  resolved: ResolvedStep,
  folder: string,
  prepared = previewLaunch(resolved, folder),
): string | undefined {
  return resolved.problem ?? prepared?.launchProblem;
}

function launchLabel(resolved: ResolvedStep, folder: string, problems: Set<string>) {
  if (resolved.step.code) return "code";
  const prepared = previewLaunch(resolved, folder);
  const problem = stepLaunchProblem(resolved, folder, prepared);
  if (problem) problems.add(problem);
  else return prepared?.label;
}

type Liveness = (pane: string) => boolean | undefined;

const paneFacts = (id: string, alive: Liveness): PaneFacts => {
  const known = alive(id);
  return known === undefined ? { id } : { id, alive: known };
};

/** A step's facts, with `pane` when its runner drives it. */
function stepFacts(
  resolved: ResolvedStep,
  progress: TaskStep,
  pane: string | undefined,
  record: TaskRecord,
  find: ReturnType<typeof documentsIn>,
  alive: Liveness,
  problems: Set<string>,
) {
  const { name, step } = resolved;
  const status = progress.status();
  const { state, problem, freshAnswer, reviews, tells } = progress.facts();
  const facts: StepFacts = { step: name, status: status.is === "absent" ? "not started" : status.is };
  if (state) facts.state = state;
  if (problem) facts.problem = problem;
  if (pane) facts.pane = paneFacts(pane, alive);
  if (status.is !== "absent") Object.assign(facts, documentFacts(step, record.folder, find));
  else facts.launch = launchLabel(resolved, record.folder, problems);
  const notes = record.notes(name);
  if (notes.length) facts.notes = notes;
  if (reviews) facts.reviews = reviews;
  if (tells.length) facts.tells = tells;
  if (freshAnswer) facts.freshAnswer = true;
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
  taskSteps(record, { task, settings }).reconcile();
  const { alive, unanswered } = askRex();
  const workflow = record.resolved(settings);
  const supervisor = record.supervisor?.pane;
  const worktreeState = record.taskWorktreeState();
  const found = taskCondition(task, record, workflow, settings, (pane) => alive(pane) ?? true);
  const unknown = unanswered();
  const condition = unknown ? null : found;
  const running = record.runningStep(workflow);
  const problems = new Set<string>();
  const progress = taskSteps(record, { task, settings, workflow });
  const find = documentsIn(record.folder, settings);
  const steps = workflow.steps.map((resolved) => {
    const pane = running?.name === resolved.name ? running.pane : undefined;
    return stepFacts(resolved, progress.step(resolved.name), pane, record, find, alive, problems);
  });
  const next = [
    ...(condition?.next ? [condition.next] : []),
    ...(worktreeState === "removed" && worktreeStillNeeded(record, workflow) ? ["keylight task worktree"] : []),
    ...(problems.size && workflow.unknownProfile ? [`keylight task run --profile ${settings.defaults.profile}`] : []),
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
    ...(problems.size && { problems: [...problems] }),
    ...(next.length && { next }),
  };
}

export const printFacts = (facts: object) => console.log(Bun.YAML.stringify(facts, null, 2).trimEnd());

export function printStatus(config: Config, settings: Settings, named: string | undefined): number {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const record = TaskRecord.open(taskFolder(repo, config, task));
  if (!record) printFacts({ task, started: false, next: ["keylight task run [--workflow NAME]"] });
  else printFacts(taskFacts(task, record, settings));
  return 0;
}

/** What a task description's front matter and heading say: its ticket and title. */
export function ticketAndTitle(folder: string): { title?: string; ticket?: string } {
  const file = join(folder, "task.md");
  if (!existsSync(file)) return {};
  const { data, body } = splitFrontmatter(readFileSync(file, "utf8"));
  const ticket = data?.ticket === undefined || data.ticket === null ? undefined : String(data.ticket).trim();
  const title = /^# (.+)$/m.exec(body)?.[1]?.trim();
  return { ...(title && { title }), ...(ticket && { ticket }) };
}

/** Where a stored task stands: the step it is at, or that it has not started or has finished. */
function progress(folder: string, settings: Settings) {
  const record = TaskRecord.open(folder);
  if (!record) return { started: false as const };
  try {
    const step = record.supervisedStep(record.resolved(settings))?.name;
    return { workflow: record.workflow, ...(step ? { step } : { finished: true as const }) };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { workflow: record.workflow, problem: err.message };
  }
}

function listedTask({ task, folder, changed, linked }: StoredTask, settings: Settings) {
  return {
    task,
    ...ticketAndTitle(folder),
    ...(linked && { linked: true }),
    ...progress(folder, settings),
    changed: changed.toISOString().slice(0, 10),
  };
}

/** `keylight task list`: the tasks stored for this repository, with what a person or the supervisor picks one by. */
export function printTaskList(config: Config, settings: Settings): number {
  const repo = currentRepo();
  printFacts({ repo: repo.name, tasks: storedTasks(repo, config).map((task) => listedTask(task, settings)) });
  return 0;
}

export function printProfiles(settings: Settings): number {
  const profiles = Object.entries(settings.profiles).map(([profile, { harness }]) => ({ profile, harness }));
  printFacts({ default: settings.defaults.profile, profiles });
  return 0;
}

interface ListedFor {
  task: string;
  folder: string;
  record: TaskRecord | null;
}

/** The steps of `workflow` the task still has to run. */
function remainingSteps(workflow: string, { folder, record }: ListedFor, settings: Settings): string[] {
  const resolved = resolveWorkflow(settings, workflow, record?.profile ?? settings.defaults.profile);
  const documented = record ? [] : documentedSteps(folder, resolved, settings);
  const done = (name: string) => (record ? record.isDone(name) : documented.includes(name));
  return resolved.steps.map(({ name }) => name).filter((name) => !done(name));
}

function listedFor(config: Config, named: string): ListedFor {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  const folder = taskFolder(repo, config, task);
  return { task, folder, record: TaskRecord.open(folder) };
}

/**
 * `keylight workflow list`: each workflow in the settings with its description
 * and steps, and for a named task, the steps each would still run.
 */
export function printWorkflows(config: Config, settings: Settings, named: string | undefined): number {
  const forTask = named === undefined ? undefined : listedFor(config, named);
  const workflows = Object.entries(settings.workflows).map(([workflow, { description, steps }]) => ({
    workflow,
    description,
    steps,
    ...(forTask && { remaining: remainingSteps(workflow, forTask, settings) }),
  }));
  printFacts({
    default: settings.defaults.workflow,
    ...(forTask && { task: forTask.task, ...(forTask.record && { workflow: forTask.record.workflow }) }),
    workflows,
  });
  return 0;
}
