// The task record: what keylight keeps about a task's progress that its
// documents cannot show, in <task folder>/.keylight.json.
//
// A caller passes the settings it has to resolve the workflow. An open
// supervised step keeps the session mode it opened with.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { documentsIn } from "./documents";
import { ConfigError, TaskError } from "./errors";
import { withRecordLock } from "./record-lock";
import { type ResolvedStep, type ResolvedWorkflow, resolveWorkflow, type Settings } from "./settings";

const RECORD_FILE = ".keylight.json";

/** The pane whose supervised runner drives the task, or, without a pane, one being opened since `since`. */
export interface Runner {
  pane?: string;
  since: string;
  step?: string;
}

/** The pane of the session supervising the task, and the condition `keylight task wait` last reported to it. */
export interface Supervisor {
  pane: string;
  session?: string;
  told?: string;
  /** Per step, the decisions it was asked for that were still outstanding; a single one from an earlier keylight. */
  tellDecisions?: Record<string, string | string[]>;
  permissionReports?: Record<string, string>;
}

/** The pane whose runner keeps the session of `step`, the run's last and done, open for follow-up work. */
export interface Retained {
  pane: string;
  step: string;
}

export interface TaskWorktree {
  path: string;
  baseCommit: string;
}

/** The fields of a step the task record reads. The step progress module owns the rest of the entry. */
interface RecordedStep {
  status: "open" | "done";
  changedAt: string;
  occurrence?: string;
}

/** The task record's typing of .keylight.json. Fields it does not name pass through each change untouched. */
interface StoredTask {
  workflow: string;
  profile: string;
  checkout: string;
  taskWorktree?: TaskWorktree;
  steps: Record<string, RecordedStep>;
  /** Each step's notes in the order given; a record written before notes accumulated holds one as a string. */
  notes?: Record<string, string[] | string>;
  runner?: Runner;
  lastSupervisedStep?: { name: string; occurrence?: string };
  supervisor?: Supervisor;
  /** The last confirmed permission prompt reported for each step, in its event log. */
  permissionReports?: Record<string, string>;
  /** The wait process delivering a permission alert to the supervisor. */
  permissionReporter?: number;
  retained?: Retained;
  /** The pane each step's session was last reopened in by `keylight step reopen`, outside the run, until another session replaces it. */
  reopened?: Record<string, string>;
  /** Why a supervised run could not start the next step. */
  stopped?: { problem: string; at: string };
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

interface CreateOptions extends OpenOptions {
  /** Documents a dry run counts as already in the folder, since a real start would copy them in first. */
  documentsToCarry?: string[];
}

function readStored(folder: string): StoredTask | null {
  const file = join(folder, RECORD_FILE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StoredTask) : null;
}

/** Written beside the record and renamed over it, so a reader never sees half a file. */
function writeStored(folder: string, stored: StoredTask) {
  const file = join(folder, RECORD_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`);
  renameSync(temporary, file);
}

const now = () => new Date().toISOString();

function openSupervisedStep(stored: StoredTask): string | undefined {
  const last = stored.lastSupervisedStep;
  if (!last?.name) return undefined;
  const step = stored.steps[last.name];
  return step?.status === "open" && step.occurrence === last.occurrence ? last.name : undefined;
}

export function processIsAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isSupervisor(
  supervisor: Supervisor | undefined,
  pane: string,
  session: string | undefined,
): supervisor is Supervisor {
  return supervisor?.pane === pane && supervisor.session === session;
}

function sameRecipient(
  supervisor: Supervisor | undefined,
  pane: string,
  session: string | undefined,
): supervisor is Supervisor {
  return session === undefined ? isSupervisor(supervisor, pane, session) : supervisor?.session === session;
}

function notesIn(stored: StoredTask, step: string): string[] {
  const notes = stored.notes?.[step];
  return typeof notes === "string" ? [notes] : [...(notes ?? [])];
}

/** Removes from `step`'s notes those a session has taken, leaving any kept since they were read. */
function dropTaken(stored: StoredTask, step: string, taken: string[]) {
  const waiting = notesIn(stored, step);
  for (const note of taken) {
    const at = waiting.indexOf(note);
    if (at !== -1) waiting.splice(at, 1);
  }
  const { [step]: _replaced, ...others } = stored.notes ?? {};
  const notes = waiting.length ? { ...others, [step]: waiting } : others;
  stored.notes = Object.keys(notes).length ? notes : undefined;
}

function forgetReopened(stored: StoredTask, step: string) {
  const { [step]: _forgotten, ...others } = stored.reopened ?? {};
  stored.reopened = Object.keys(others).length ? others : undefined;
}

/** What the supervisor was told about a tell: the decision it was asked for, and the condition it now knows. */
interface ToldSupervisor {
  decision?: { step: string; told: string[] };
  condition?: string;
}

/**
 * The run a step belongs to, as the task record holds it on disk while one
 * change has the lock. The step progress module changes a step through it
 * wherever that changes the run too.
 */
export interface RecordedRun {
  /** Absent in a manual run. */
  readonly runner: Runner | undefined;
  /** The step the runner last opened, while that occurrence is still open. */
  openSupervisedStep(): string | undefined;
  supervises(pane: string, session: string | undefined): boolean;
  /** A step opened: the runner in `pane` moves onto it, the notes its session took go and any stop clears. */
  stepOpened(
    name: string,
    occurrence: string | undefined,
    by: { pane?: string; taken: string[]; newSession: boolean },
  ): void;
  /** Records what was told to the supervisor, while the same session still supervises. */
  toldSupervisor(pane: string, session: string | undefined, told: ToldSupervisor): void;
}

function recordedRun(stored: StoredTask): RecordedRun {
  return {
    runner: stored.runner,
    openSupervisedStep: () => openSupervisedStep(stored),
    supervises: (pane, session) => isSupervisor(stored.supervisor, pane, session),
    stepOpened(name, occurrence, { pane, taken, newSession }) {
      if (newSession) forgetReopened(stored, name);
      if (pane && stored.runner?.pane === pane) {
        stored.runner.step = name;
        stored.lastSupervisedStep = { name, occurrence };
      }
      dropTaken(stored, name, taken);
      stored.stopped = undefined;
    },
    toldSupervisor(pane, session, { decision, condition }) {
      const supervisor = stored.supervisor;
      if (!sameRecipient(supervisor, pane, session)) return;
      if (decision) supervisor.tellDecisions = { ...supervisor.tellDecisions, [decision.step]: decision.told };
      if (condition) supervisor.told = condition;
    },
  };
}

/** Throws a ConfigError naming the workflow or profile the settings do not define. */
export function checkTarget(settings: Settings, { workflow, profile }: Target): ResolvedWorkflow {
  const resolved = resolveWorkflow(settings, workflow, profile);
  if (resolved.unknownProfile) throw new ConfigError(resolved.unknownProfile);
  return resolved;
}

/**
 * The leading steps of the workflow whose documents are already in the task
 * folder, or among `pending` on their way into it, which a new record counts
 * as done.
 */
export function documentedSteps(
  folder: string,
  workflow: ResolvedWorkflow,
  settings: Settings,
  pending: readonly string[] = [],
): string[] {
  const find = documentsIn(folder, settings, pending);
  const documented: string[] = [];
  for (const { name, step } of workflow.steps) {
    if (!step.produces || !find(step.produces)) break;
    documented.push(name);
  }
  return documented;
}

let change: <S, T>(record: TaskRecord, apply: (stored: S, run: RecordedRun) => T) => T;
let snapshot: <S>(record: TaskRecord) => S;

export class TaskRecord {
  static {
    change = (record, apply) => record.change((stored) => apply(stored as never, recordedRun(stored)));
    snapshot = (record) => record.stored as never;
  }

  private constructor(
    readonly folder: string,
    private stored: StoredTask,
    private readonly dryRun: boolean,
  ) {}

  static open(folder: string, { dryRun = false }: OpenOptions = {}): TaskRecord | null {
    const stored = readStored(folder);
    return stored ? new TaskRecord(folder, stored, dryRun) : null;
  }

  /**
   * A record for a task that has none, or null when it already has one. Steps
   * whose documents are already in the task folder, or to be carried into it,
   * count as done.
   */
  static create(
    folder: string,
    target: Target & { checkout: string },
    settings: Settings,
    { dryRun = false, documentsToCarry = [] }: CreateOptions = {},
  ): TaskRecord | null {
    const resolved = checkTarget(settings, target);
    const stored: StoredTask = {
      workflow: target.workflow,
      profile: target.profile,
      checkout: target.checkout,
      steps: {},
    };
    for (const name of documentedSteps(folder, resolved, settings, documentsToCarry))
      stored.steps[name] = { status: "done", changedAt: now() };
    if (dryRun) return readStored(folder) ? null : new TaskRecord(folder, stored, dryRun);
    const created = withRecordLock(folder, () => {
      if (readStored(folder)) return false;
      writeStored(folder, stored);
      return true;
    });
    return created ? new TaskRecord(folder, stored, dryRun) : null;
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
      const workflow = target.workflow ?? settings.defaults.workflow;
      const profile = target.profile ?? settings.defaults.profile;
      // Another process may create it first.
      return (
        TaskRecord.create(folder, { ...target, workflow, profile }, settings, options) ??
        TaskRecord.openOrCreate(folder, target, settings, options)
      );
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

  get runner(): Runner | undefined {
    return this.stored.runner;
  }

  get supervisor(): Supervisor | undefined {
    return this.stored.supervisor;
  }

  supervises(pane: string, session: string | undefined): boolean {
    return isSupervisor(this.stored.supervisor, pane, session);
  }

  get permissionReports(): Readonly<Record<string, string>> {
    return this.stored.permissionReports ?? {};
  }

  get retained(): Retained | undefined {
    return this.stored.retained;
  }

  get stopped(): string | undefined {
    return this.stored.stopped?.problem;
  }

  get stoppedAt(): string | undefined {
    return this.stored.stopped?.at;
  }

  /** The steps in the order they were first recorded, whichever workflow they belong to. */
  recordedSteps(): string[] {
    return Object.keys(this.stored.steps);
  }

  doneSteps(): string[] {
    return this.recordedSteps().filter((name) => this.isDone(name));
  }

  isDone(name: string): boolean {
    return this.stored.steps[name]?.status === "done";
  }

  /** The notes waiting for the next session of `step`, oldest first. */
  notes(step: string): string[] {
    return notesIn(this.stored, step);
  }

  /**
   * The step this runner drives, which can start later than the first
   * unfinished step with --from. The step to resume is the fallback for a
   * code step or a runner recorded before it named its step.
   */
  runningStep(workflow: ResolvedWorkflow): (ResolvedStep & { pane: string; since: string }) | undefined {
    const runner = this.stored.runner;
    if (!runner?.pane || runner.pane === this.stored.retained?.pane) return undefined;
    const next = runner.step === undefined ? this.supervisedStep(workflow) : this.supervisedStepIn(workflow);
    if (!next || (runner.step !== undefined && runner.step !== next.name)) return undefined;
    const driven = next.step.code !== undefined || this.stored.steps[next.name]?.status === "open";
    return driven ? { ...next, pane: runner.pane, since: runner.since } : undefined;
  }

  /** The pane `step`'s session was last reopened in, which may have closed since. */
  reopenedPane(step: string): string | undefined {
    return this.stored.reopened?.[step];
  }

  /** Whether another process has changed the record since this one read it. */
  changedSince(): boolean {
    return JSON.stringify(readStored(this.folder)) !== JSON.stringify(this.stored);
  }

  /** Reads the record again, for what another process has changed since. */
  reload() {
    if (this.dryRun) return true;
    const stored = readStored(this.folder);
    if (stored) this.stored = stored;
    return !!stored;
  }

  /** The task's workflow under its profile, by the settings given. */
  resolved(settings: Settings): ResolvedWorkflow {
    return resolveWorkflow(settings, this.workflow, this.profile);
  }

  /** The first step of the task's workflow, as resolved, that is not done, or undefined when every step is. */
  nextStep(workflow: ResolvedWorkflow): ResolvedStep | undefined {
    return workflow.steps.find(({ name }) => !this.isDone(name));
  }

  /** Resumes the open supervised step, or starts with the first unfinished step. */
  supervisedStep(workflow: ResolvedWorkflow): ResolvedStep | undefined {
    return this.supervisedStepIn(workflow) ?? this.nextStep(workflow);
  }

  private supervisedStepIn(workflow: ResolvedWorkflow): ResolvedStep | undefined {
    const last = openSupervisedStep(this.stored);
    return workflow.workflow === this.workflow ? workflow.steps.find(({ name }) => name === last) : undefined;
  }

  /** Changes the workflow or profile; a name the settings do not define is refused before anything is written. */
  retarget(target: Partial<Target>, settings: Settings) {
    this.change((stored) => {
      const workflow = target.workflow ?? stored.workflow;
      const profile = target.profile ?? stored.profile;
      const resolved = resolveWorkflow(settings, workflow, profile);
      // The profile already recorded may have gone from the settings; only a newly given one is refused here.
      if (target.profile && resolved.unknownProfile) throw new ConfigError(resolved.unknownProfile);
      if (workflow !== stored.workflow) stored.lastSupervisedStep = undefined;
      Object.assign(stored, { workflow, profile });
    });
  }

  /** Takes the notes a session of the open step `name` was resumed with; a note kept since they were read waits. */
  takeNotes(name: string, taken: string[]) {
    if (taken.length) this.change((stored) => dropTaken(stored, name, taken));
  }

  restoreNotes(name: string, notes: string[]) {
    if (notes.length)
      this.change((stored) => {
        stored.notes = { ...stored.notes, [name]: [...notes, ...notesIn(stored, name)] };
      });
  }

  /**
   * Makes `pane` the task's runner, or with none claims the runner's place for
   * a pane about to be opened, and returns the runner recorded. `blocked` sees
   * the runner and any retained session as they are under the lock and returns
   * why the place is taken, which is thrown as a TaskError. A runner taking its
   * pane clears the last stop, since the run it could not start is starting.
   */
  takeRunner(
    pane: string | undefined,
    blocked: (runner: Runner | undefined, retained: Retained | undefined) => string | null,
  ): Runner {
    const runner: Runner = { ...(pane && { pane }), since: now() };
    this.change((stored) => {
      const why = blocked(stored.runner, stored.retained);
      if (why) throw new TaskError(why);
      stored.runner = runner;
      if (pane) stored.stopped = undefined;
    });
    return runner;
  }

  /** Records that the runner in `pane` keeps the session of `step`, the run's last, open now that it is done. */
  recordRetained(pane: string, step: string) {
    this.change((stored) => {
      stored.retained = { pane, step };
    });
  }

  /** Records that the session retained in `pane` has closed, unless a runner has taken over from it since. */
  releaseRetained(pane: string) {
    this.change((stored) => {
      if (stored.retained?.pane === pane) stored.retained = undefined;
    });
  }

  /** Takes over from a retained session, which then closes: the runner continuing the task has opened its step. */
  takeOverRetained() {
    this.change((stored) => {
      stored.retained = undefined;
    });
  }

  /**
   * Makes the session in `pane` the supervisor, keeping what that supervisor was already told.
   * `blocked` sees the supervisor as it is under the lock and returns why the
   * pane may not supervise, which is thrown as a TaskError.
   */
  recordSupervisor(pane: string, blocked: (supervisor: Supervisor | undefined) => string | null, session?: string) {
    this.change((stored) => {
      const why = blocked(stored.supervisor);
      if (why) throw new TaskError(why);
      const previous = stored.supervisor;
      if (sameRecipient(previous, pane, session)) previous.pane = pane;
      else stored.supervisor = { pane, session };
    });
  }

  /** Records what was last reported to the supervisor, while the same session still supervises. */
  recordTold(pane: string, condition: string, session?: string): boolean {
    return this.change((stored) => {
      const supervisor = stored.supervisor;
      if (!sameRecipient(supervisor, pane, session)) return false;
      supervisor.told = condition;
      return true;
    });
  }

  /** Claims one outstanding prompt for this wait, without keeping the record locked while it wakes the supervisor. */
  claimPermissionReport(pane: string, step: string, id: string, session?: string): boolean {
    const previous = this.permissionReports[step];
    let claimed = false;
    this.change((stored) => {
      const supervisor = stored.supervisor;
      if (!isSupervisor(supervisor, pane, session) || supervisor.permissionReports?.[step] === id) return;
      if (stored.permissionReports?.[step] !== previous || processIsAlive(stored.permissionReporter)) return;
      stored.permissionReporter = process.pid;
      claimed = true;
    });
    return claimed;
  }

  /** Releases the wait's claim and acknowledges the prompt once it reached the supervisor. */
  finishPermissionReport(pane: string, step: string, id: string, delivered: boolean, session?: string) {
    this.change((stored) => {
      if (stored.permissionReporter !== process.pid) return;
      stored.permissionReporter = undefined;
      if (!delivered) return;
      stored.permissionReports = { ...stored.permissionReports, [step]: id };
      const supervisor = stored.supervisor;
      if (sameRecipient(supervisor, pane, session)) {
        supervisor.permissionReports = { ...supervisor.permissionReports, [step]: id };
        supervisor.told ??= `${step}:permission:${id}`;
      }
    });
  }

  /** Gives up the runner's place as the runner in `pane` exits, unless another runner has taken it since. */
  releaseRunner(pane: string) {
    this.change((stored) => {
      if (stored.runner?.pane === pane) stored.runner = undefined;
    });
  }

  /** A split can return after its runner took over. Only settle a claim that still owns the place. */
  settleClaim(claim: Runner, pane: string | undefined) {
    this.change((stored) => {
      if (stored.runner?.since !== claim.since || stored.runner.pane) return false;
      stored.runner = pane === undefined ? undefined : { pane, since: now() };
    });
  }

  /** Records why a supervised run could not start the next step, and gives up a claim no pane took. */
  recordStop(problem: string) {
    this.change((stored) => {
      stored.stopped = { problem, at: now() };
      if (!stored.runner?.pane) stored.runner = undefined;
    });
  }

  /** Records the task worktree, and marks every step of the workflow that creates it done. */
  recordTaskWorktree(worktree: TaskWorktree, settings: Settings) {
    this.change((stored) => {
      stored.taskWorktree = worktree;
      for (const { name, step } of resolveWorkflow(settings, stored.workflow, stored.profile).steps) {
        if (step.code === "worktree") stored.steps[name] = { status: "done", changedAt: now() };
      }
    });
  }

  /** Adds a note for the next session of `step`, after any already waiting for it. */
  keepNote(step: string, note: string) {
    this.change((stored) => {
      stored.notes = { ...stored.notes, [step]: [...notesIn(stored, step), note] };
    });
  }

  /**
   * Adds a note for the next session of `step` unless, under the lock, the step
   * has opened, and returns its status then, open or done, for the caller to
   * say why no note was kept.
   */
  keepNoteUnlessOpened(step: string, note: string): RecordedStep["status"] | undefined {
    let status: RecordedStep["status"] | undefined;
    this.change((stored) => {
      status = stored.steps[step]?.status;
      if (status) return false;
      stored.notes = { ...stored.notes, [step]: [...notesIn(stored, step), note] };
    });
    return status;
  }

  /** Records the pane `step`'s session has been reopened in. Nothing else about the task changes. */
  recordReopened(step: string, pane: string) {
    this.change((stored) => {
      stored.reopened = { ...stored.reopened, [step]: pane };
    });
  }

  /**
   * Applies one change to the record as it is on disk, holding the lock, so a
   * change another process made meanwhile is kept. A change that throws writes
   * nothing. Returning false leaves the record as read. Returns what the
   * change returned.
   */
  private change<T>(apply: (stored: StoredTask) => T): T {
    if (this.dryRun) return apply(this.stored);
    return withRecordLock(this.folder, () => {
      const stored = structuredClone(readStored(this.folder) ?? this.stored);
      const result = apply(stored);
      if (result !== false) writeStored(this.folder, stored);
      this.stored = stored;
      return result;
    });
  }
}

/**
 * One locked change on the task record as it is on disk, for the step
 * progress module, which types the record its own way. A change returning
 * false writes nothing. It never appends to an event log or starts another
 * change, since the lock is not re-entrant.
 */
export const lendChange = change;

/** This process's snapshot of the task record, for the step progress module's questions. */
export const lendSnapshot = snapshot;
