// What the `keylight task run` test files share: building and reading a task's record, and reading a run's output.

import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lendChange, lendSnapshot, TaskRecord } from "../record";
import { loadSettings, type Settings } from "../settings";
import { type StepState, type TaskStep, type TaskSteps, taskSteps } from "../step-progress";
import { recordedStep, type StoredProgress, type StoredStep } from "../step-progress/stored";
import type { Launch } from "./fakes/harness";
import { keylight, type TempRepo } from "./support";

export const plain = (text: string) => Bun.stripANSI(text);
export const banners = (stdout: string) =>
  plain(stdout)
    .split("\n")
    .filter((line) => line.startsWith("▸ "));
export const stepOf = (launch: Launch) => launch.env.KEYLIGHT_STEP;
export const valueAfter = (launch: Launch, flag: string) => launch.argv[launch.argv.indexOf(flag) + 1] ?? "";

/** The step reads and setters the tests seed and assert through, beside the record's own members. */
interface StepFixtures {
  /** The task's steps through the step progress module. */
  steps(): TaskSteps;
  progress(name: string): TaskStep;
  /** The step as this instance last read it from the record, with its tells' progress projected. */
  step(name: string): ReturnType<typeof recordedStep>;
  /** The step's tells, as `keylight task status` states them. */
  tellHistory(name: string): ReturnType<TaskStep["facts"]>["tells"];
  /** Opens the step through the step progress module, as a run does. */
  openStep(name: string, ...opening: Parameters<TaskStep["open"]>): string | undefined;
  /** Seeds the step as done, with no evidence check: a test-only shortcut. */
  finishStep(name: string): void;
  /** Caches the open step's state, as if its runner had derived it. */
  recordState(name: string, state: StepState): void;
}

export type RecordWithSteps = TaskRecord & StepFixtures;

type SeededRecord = { steps: Record<string, StoredStep> };

/** `record` with the step fixtures, over the step progress module for the task `task` resolved by `settings`. */
export function withSteps(record: TaskRecord, settings: Settings, task = "demo"): RecordWithSteps {
  const steps = () => taskSteps(record, { task, settings });
  const step = (name: string) => steps().step(name);
  const now = () => new Date().toISOString();
  const fixtures: StepFixtures = {
    steps,
    progress: step,
    step: (name) => recordedStep(lendSnapshot<StoredProgress>(record), name),
    tellHistory: (name) => {
      steps().reconcile();
      return step(name).facts().tells;
    },
    openStep: (name, ...opening) => step(name).open(...opening),
    finishStep: (name) =>
      lendChange(record, (stored: SeededRecord) => {
        const { session, answer } = stored.steps[name] ?? {};
        stored.steps[name] = {
          status: "done",
          changedAt: now(),
          ...(session && { session }),
          ...(answer && { answer }),
        };
      }),
    recordState: (name, state) => {
      if (!step(name).recordState(state)) throw new Error(`${name} is not open`);
    },
  };
  return Object.assign(record, fixtures);
}

export function readRecord(repo: TempRepo, task = "demo"): RecordWithSteps {
  const record = TaskRecord.open(repo.folder(task));
  if (!record) throw new Error(`task ${task} has no record`);
  return withSteps(record, loadSettings(repo.configDir, repo.checkout), task);
}

/** Each step of the task's workflow with what `read` finds for it, leaving out the steps it finds nothing for. */
function byStep<T>(repo: TempRepo, task: string, read: (record: RecordWithSteps, step: string) => T | undefined) {
  const record = readRecord(repo, task);
  const found: Record<string, T> = {};
  for (const { name } of record.resolved(loadSettings(repo.configDir, repo.checkout)).steps) {
    const value = read(record, name);
    if (value !== undefined) found[name] = value;
  }
  return found;
}

export const stepRecords = (repo: TempRepo, task = "demo") => byStep(repo, task, (record, step) => record.step(step));
export const notesOf = (repo: TempRepo, task = "demo") =>
  byStep(repo, task, (record, step) => {
    const notes = record.notes(step);
    return notes.length ? notes : undefined;
  });

interface StepFixture {
  /** Done unless given. */
  status?: StoredStep["status"];
  harness?: NonNullable<StoredStep["session"]>["harness"];
  session?: string;
}

interface RecordFixture {
  workflow?: string;
  /** A profile the settings may no longer define. */
  profile?: string;
  taskWorktree?: { path: string; baseCommit?: string };
}

/** A record for the task `demo`, made through the record module with its steps in the given state; it replaces any record there. */
export function writeRecord(repo: TempRepo, steps: Record<string, StepFixture>, more: RecordFixture = {}) {
  rmSync(join(repo.folder("demo"), ".keylight.json"), { force: true });
  const loaded = loadSettings(repo.configDir, repo.checkout);
  const profile = more.profile ?? loaded.defaults.profile;
  const settings = loaded.profiles[profile]
    ? loaded
    : { ...loaded, profiles: { ...loaded.profiles, [profile]: loaded.profiles.claude! } };
  const workflow = more.workflow ?? "design";
  const created = TaskRecord.create(repo.folder("demo"), { workflow, profile, checkout: repo.checkout }, settings)!;
  const record = withSteps(created, settings);
  for (const [name, { status = "done", harness, session }] of Object.entries(steps)) {
    if (harness || status === "open") record.openStep(name, { harness: harness ?? "claude", id: session });
    if (status === "done") record.finishStep(name);
  }
  const worktree = more.taskWorktree;
  if (worktree) record.recordTaskWorktree({ path: worktree.path, baseCommit: worktree.baseCommit ?? "base" }, settings);
}

export const documents = (repo: TempRepo) => `Documents: http://localhost:${repo.viewer.port}/view/demo-repo/demo\n`;
export const done = (...names: string[]) => Object.fromEntries(names.map((name) => [name, {}]));

export function writeWorkflows(repo: TempRepo, yaml: string) {
  writeFileSync(join(repo.configDir, "config.yaml"), yaml);
}

export function logs(repo: TempRepo): string[] {
  const dir = join(repo.home, ".keylight/logs", repo.name, "demo");
  return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
}

/** `keylight task status`, which must succeed, read back as YAML. */
// biome-ignore lint/suspicious/noExplicitAny: parsed YAML, asserted on by field
export async function statusFacts(): Promise<any> {
  const result = await keylight("task", "status");
  if (result.code !== 0 || result.stderr) throw new Error(`keylight task status failed: ${result.stderr}`);
  return Bun.YAML.parse(result.stdout);
}
