// The task record: what keylight keeps about a task's progress that its
// documents cannot show, in <task folder>/.keylight.json.
//
// It holds no settings: a caller passes the settings it has, so a run that
// reloads them between steps only resolves the workflow again.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findDocument } from "./documents";
import { ConfigError, type Launch, type ResolvedWorkflow, resolveWorkflow, type Settings } from "./settings";

const RECORD_FILE = ".keylight.json";

export interface StepSession {
  harness: Launch["harness"];
  /** Absent until the harness reports it. */
  id?: string;
}

export interface StepRecord {
  status: "open" | "done";
  changedAt: string;
  session?: StepSession;
}

export interface TaskWorktree {
  path: string;
  baseCommit: string;
}

interface Stored {
  workflow: string;
  profile: string;
  checkout: string;
  taskWorktree?: TaskWorktree;
  steps: Record<string, StepRecord>;
  notes?: Record<string, string>;
}

/** Whether the worktree step has created the task worktree, and whether it is still on disk. */
type TaskWorktreeState = "absent" | "present" | "removed";

interface Target {
  workflow: string;
  profile: string;
}

interface OpenOptions {
  /** Keep every change in memory and write nothing. */
  dryRun?: boolean;
}

function readStored(folder: string): Stored | null {
  const file = join(folder, RECORD_FILE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Stored) : null;
}

/** Written beside the record and renamed over it, so a reader never sees half a file. */
function writeStored(folder: string, stored: Stored) {
  const file = join(folder, RECORD_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`);
  renameSync(temporary, file);
}

const now = () => new Date().toISOString();

/** Throws a ConfigError naming the workflow or profile the settings do not define. */
export function checkTarget(settings: Settings, { workflow, profile }: Target): ResolvedWorkflow {
  const resolved = resolveWorkflow(settings, workflow, profile);
  if (resolved.unknownProfile) throw new ConfigError(resolved.unknownProfile);
  return resolved;
}

export class TaskRecord {
  private constructor(
    readonly folder: string,
    private stored: Stored,
    private readonly dryRun: boolean,
  ) {}

  static open(folder: string, { dryRun = false }: OpenOptions = {}): TaskRecord | null {
    const stored = readStored(folder);
    return stored ? new TaskRecord(folder, stored, dryRun) : null;
  }

  /**
   * A record for a task that has none, or null when it already has one. Steps
   * whose documents are already in the task folder count as done.
   */
  static create(
    folder: string,
    target: Target & { checkout: string },
    settings: Settings,
    { dryRun = false }: OpenOptions = {},
  ): TaskRecord | null {
    const resolved = checkTarget(settings, target);
    if (readStored(folder)) return null;
    const stored: Stored = { workflow: target.workflow, profile: target.profile, checkout: target.checkout, steps: {} };
    for (const { name, step } of resolved.steps) {
      if (!step.produces || !findDocument(folder, step.produces, settings)) break;
      stored.steps[name] = { status: "done", changedAt: now() };
    }
    if (!dryRun) writeStored(folder, stored);
    return new TaskRecord(folder, stored, dryRun);
  }

  /** The task's record, created with the settings' defaults for whatever `target` leaves out, then retargeted to it. */
  static openOrCreate(
    folder: string,
    target: Partial<Target> & { checkout: string },
    settings: Settings,
    options: OpenOptions = {},
  ): TaskRecord {
    const record = TaskRecord.open(folder, options);
    if (!record) {
      const workflow = target.workflow ?? settings.default;
      const profile = target.profile ?? settings.profile;
      return TaskRecord.create(folder, { ...target, workflow, profile }, settings, options)!;
    }
    if (target.workflow || target.profile) record.retarget(target, settings);
    return record;
  }

  get workflow(): string {
    return this.stored.workflow;
  }

  get profile(): string {
    return this.stored.profile;
  }

  /** The checkout the task's steps run in until the worktree step has run. */
  get checkout(): string {
    return this.stored.checkout;
  }

  get taskWorktree(): TaskWorktree | undefined {
    return this.stored.taskWorktree;
  }

  taskWorktreeState(): TaskWorktreeState {
    const worktree = this.stored.taskWorktree;
    if (!worktree) return "absent";
    return existsSync(worktree.path) ? "present" : "removed";
  }

  step(name: string): StepRecord | undefined {
    return this.stored.steps[name];
  }

  isDone(name: string): boolean {
    return this.stored.steps[name]?.status === "done";
  }

  note(step: string): string | undefined {
    return this.stored.notes?.[step];
  }

  /** The task's workflow under its profile, by the settings given. */
  resolved(settings: Settings): ResolvedWorkflow {
    return resolveWorkflow(settings, this.workflow, this.profile);
  }

  /** The first step of the workflow that is not done, or undefined when every step is. */
  nextStep(settings: Settings): string | undefined {
    return this.resolved(settings).steps.find(({ name }) => !this.isDone(name))?.name;
  }

  /** Changes the workflow or profile; a name the settings do not define is refused before anything is written. */
  retarget(target: Partial<Target>, settings: Settings) {
    const workflow = target.workflow ?? this.workflow;
    const profile = target.profile ?? this.profile;
    const resolved = resolveWorkflow(settings, workflow, profile);
    // The profile already recorded may have gone from the settings; only a newly given one is refused here.
    if (target.profile && resolved.unknownProfile) throw new ConfigError(resolved.unknownProfile);
    this.change((stored) => {
      stored.workflow = workflow;
      stored.profile = profile;
    });
  }

  /** Opens a step in a session, which takes the step's note: a note reaches one session. */
  openStep(name: string, session: StepSession) {
    this.change((stored) => {
      stored.steps[name] = { status: "open", changedAt: now(), session };
      const { [name]: _taken, ...notes } = stored.notes ?? {};
      stored.notes = Object.keys(notes).length ? notes : undefined;
    });
  }

  /** The id of the session `openStep` started, once its harness reports it. */
  recordSession(name: string, id: string) {
    this.changeStep(name, "open", (step) => ({ ...step, ...(step.session && { session: { ...step.session, id } }) }));
  }

  finishStep(name: string) {
    this.changeStep(name, "done");
  }

  /** Records the task worktree, and marks every step of the workflow that creates it done. */
  recordTaskWorktree(worktree: TaskWorktree, settings: Settings) {
    const creators = this.resolved(settings).steps.filter(({ step }) => step.code === "worktree");
    this.change((stored) => {
      stored.taskWorktree = worktree;
      for (const { name } of creators) stored.steps[name] = { status: "done", changedAt: now() };
    });
  }

  /** Keeps a note for the next session of `step`. */
  keepNote(step: string, note: string) {
    this.change((stored) => {
      stored.notes = { ...stored.notes, [step]: note };
    });
  }

  private changeStep(
    name: string,
    status: StepRecord["status"],
    update: (step: Partial<StepRecord>) => Partial<StepRecord> = (step) => step,
  ) {
    this.change((stored) => {
      const { session } = update(stored.steps[name] ?? {});
      stored.steps[name] = { status, changedAt: now(), ...(session && { session }) };
    });
  }

  /** Applies one change to the record as it is on disk, so a change another process made meanwhile is kept. */
  private change(apply: (stored: Stored) => void) {
    if (!this.dryRun) this.stored = readStored(this.folder) ?? this.stored;
    apply(this.stored);
    if (!this.dryRun) writeStored(this.folder, this.stored);
  }
}
