// The task record: what keylight keeps about a task's progress that its
// documents cannot show, in <task folder>/.keylight.json.
//
// A caller passes the settings it has to resolve the workflow. An open
// supervised step keeps the session mode it opened with.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withRecordLock } from "../core/record-lock";
import {
  applyObservations,
  claimWaitingTells,
  decideAttempt,
  nextTellOutcome,
  observedAttempts,
  pendingDecisionRef,
  type TellDecision,
  type TellHistory,
  type TellObservation,
  type TellOutcome,
  type TellTarget,
  tellMessage,
  tellProgress,
  tellStatus,
} from "../core/tells";
import { findDocument } from "./documents";
import { ConfigError, TaskError } from "./errors";
import {
  type Launch,
  type ResolvedStep,
  type ResolvedWorkflow,
  resolveWorkflow,
  type Settings,
  type Step,
} from "./settings";

const RECORD_FILE = ".keylight.json";

export interface StepSession {
  harness: Launch["harness"];
  /** Absent until the harness reports it. */
  id?: string;
}

/**
 * What an open step's supervised run is waiting for. The step's runner keeps it
 * current. A hold or release also records the resulting state.
 */
export type StepState =
  | { is: "working" }
  /** An interactive session idle in its pane, for the person to carry on there. */
  | { is: "waiting" }
  /** An interactive step its session delivered at `at`, awaiting the person's answer. */
  | { is: "delivered"; at: string }
  /** An explicitly held autonomous step, with `delivered` once its delivery has stood through a turn end or quit. */
  | { is: "held"; delivered: boolean }
  /** An autonomous session that stopped without delivering. */
  | { is: "stalled" }
  /** A session from which no hook has arrived since its launch. */
  | { is: "not-started" }
  /** The harness confirmed a human permission prompt, named by its occurrence. */
  | { is: "permission"; request: string }
  | { is: "problem"; problem: string };

/** How the person answered whether a step is complete: done, done and stopping, or not yet. */
export type AnswerOutcome = "done" | "done-stop" | "open";

/** The person's answer for a step, given through `keylight step answer`. */
export interface StepAnswer {
  outcome: AnswerOutcome;
  at: string;
}

export function sameAnswer(a: StepAnswer | undefined, b: StepAnswer | undefined) {
  return a?.outcome === b?.outcome && a?.at === b?.at;
}

export interface StepRecord {
  status: "open" | "done";
  changedAt: string;
  /** Identifies this opening of the step across runner and session replacements. */
  occurrence?: string;
  sessionMode?: Pick<Step, "mode" | "confirm">;
  session?: StepSession;
  state?: StepState;
  /** Identifies the run that reported the current problem. */
  problemAt?: string;
  /** Kept once the step is done, to say whether the person's answer ended it. */
  answer?: StepAnswer;
  heldAt?: string;
  freshAnswer?: true;
  /** The process checking the evidence for an affirmative answer. */
  checkingAnswer?: number;
}

interface TellProgress {
  lastTell?: string;
  activeAttempt?: string;
  pendingTells?: true;
  queuedTell?: true;
}

type Opening = StepRecord & TellProgress;

export type StepProgress = Pick<StepRecord, "answer" | "heldAt" | "occurrence" | "freshAnswer" | "checkingAnswer"> &
  TellProgress;

export function canAskForAnswer(opening?: StepProgress): boolean {
  return !opening?.pendingTells && !opening?.checkingAnswer && (!opening?.answer || opening.answer.outcome === "open");
}

export function openedStep(step: Step, record: StepRecord | undefined): Step {
  const session = record?.status === "open" ? record.sessionMode : undefined;
  return session ? { ...step, mode: session.mode, confirm: session.confirm } : step;
}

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

interface Stored extends TellHistory {
  workflow: string;
  profile: string;
  checkout: string;
  taskWorktree?: TaskWorktree;
  steps: Record<string, StepRecord>;
  /** Each step's notes in the order given; a record written before notes accumulated holds one as a string. */
  notes?: Record<string, string[] | string>;
  runner?: Runner;
  lastSupervisedStep?: { name: string; occurrence?: string };
  supervisor?: Supervisor;
  tellReporter?: number;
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

function openSupervisedStep(stored: Stored): string | undefined {
  const last = stored.lastSupervisedStep;
  if (!last?.name) return undefined;
  const step = stored.steps[last.name];
  return step?.status === "open" && step.occurrence === last.occurrence ? last.name : undefined;
}

function processIsAlive(pid: number | undefined): boolean {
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

function notesIn(stored: Stored, step: string): string[] {
  const notes = stored.notes?.[step];
  return typeof notes === "string" ? [notes] : [...(notes ?? [])];
}

function openingIn(stored: Stored, name: string): Opening | undefined {
  let step = stored.steps[name];
  if (step?.checkingAnswer && !processIsAlive(step.checkingAnswer)) step = { ...step, checkingAnswer: undefined };
  if (step?.status !== "open" || !stored.tells?.length || !step.occurrence) return step;
  return { ...step, ...tellProgress(stored, step.occurrence) };
}

function targetedOpening(stored: Stored, name: string, occurrence?: string) {
  const current = openingIn(stored, name);
  if (current?.status !== "open" || current.occurrence !== occurrence)
    throw new TaskError(`${name} is no longer the targeted open step.`);
  return current;
}

function matchesTarget(stored: Stored, target: TellTarget) {
  const step = stored.steps[target.step];
  return (
    openSupervisedStep(stored) === target.step &&
    step?.occurrence === target.occurrence &&
    step.session?.id === target.session &&
    stored.runner?.step === target.step &&
    stored.runner.pane === target.pane &&
    stored.runner.since === target.since
  );
}

/** Removes from `step`'s notes those a session has taken, leaving any kept since they were read. */
function dropTaken(stored: Stored, step: string, taken: string[]) {
  const waiting = notesIn(stored, step);
  for (const note of taken) {
    const at = waiting.indexOf(note);
    if (at !== -1) waiting.splice(at, 1);
  }
  const { [step]: _replaced, ...others } = stored.notes ?? {};
  const notes = waiting.length ? { ...others, [step]: waiting } : others;
  stored.notes = Object.keys(notes).length ? notes : undefined;
}

function forgetReopened(stored: Stored, step: string) {
  const { [step]: _forgotten, ...others } = stored.reopened ?? {};
  stored.reopened = Object.keys(others).length ? others : undefined;
}

/** Throws a ConfigError naming the workflow or profile the settings do not define. */
export function checkTarget(settings: Settings, { workflow, profile }: Target): ResolvedWorkflow {
  const resolved = resolveWorkflow(settings, workflow, profile);
  if (resolved.unknownProfile) throw new ConfigError(resolved.unknownProfile);
  return resolved;
}

/** The leading steps of the workflow whose documents are already in the task folder, which a new record counts as done. */
export function documentedSteps(folder: string, workflow: ResolvedWorkflow, settings: Settings): string[] {
  const documented: string[] = [];
  for (const { name, step } of workflow.steps) {
    if (!step.produces || !findDocument(folder, step.produces, settings)) break;
    documented.push(name);
  }
  return documented;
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
    const stored: Stored = { workflow: target.workflow, profile: target.profile, checkout: target.checkout, steps: {} };
    for (const name of documentedSteps(folder, resolved, settings))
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
      const workflow = target.workflow ?? settings.default;
      const profile = target.profile ?? settings.profile;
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

  step(name: string): Opening | undefined {
    const step = openingIn(this.stored, name);
    // Older task records can still cache a hold inferred from prompts.
    return step?.state?.is === "held" && !step.heldAt ? { ...step, state: undefined } : step;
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
    const next = runner.step === undefined ? this.supervisedStep(workflow) : this.supervisedOpening(workflow);
    if (!next || (runner.step !== undefined && runner.step !== next.name)) return undefined;
    const driven = next.step.code !== undefined || this.step(next.name)?.status === "open";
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

  /** Resumes the supervised opening, or starts with the first unfinished step. */
  supervisedStep(workflow: ResolvedWorkflow): ResolvedStep | undefined {
    return this.supervisedOpening(workflow) ?? this.nextStep(workflow);
  }

  private supervisedOpening(workflow: ResolvedWorkflow): ResolvedStep | undefined {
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

  /**
   * Opens a step in a session, which takes the notes its opening carries, so a
   * note reaches one session; a note kept since the session was prepared
   * waits for the step's next one. Recovery keeps the open step's identity,
   * answer and hold, even when it needs a different session.
   */
  openStep(
    name: string,
    session: StepSession,
    {
      continuing = false,
      taken = [],
      pane,
      sessionMode,
    }: { continuing?: boolean; taken?: string[]; pane?: string; sessionMode?: StepRecord["sessionMode"] } = {},
  ) {
    this.change((stored) => {
      const previous = stored.steps[name];
      if (previous?.session?.id !== session.id) forgetReopened(stored, name);
      const kept = continuing && previous?.status === "open" ? previous : undefined;
      const occurrence = kept ? kept.occurrence : crypto.randomUUID();
      stored.steps[name] = {
        status: "open",
        changedAt: now(),
        session,
        occurrence,
        sessionMode: kept?.sessionMode ?? sessionMode,
        answer: kept?.answer,
        heldAt: kept?.heldAt,
        freshAnswer: kept?.freshAnswer,
        checkingAnswer: kept?.checkingAnswer,
        state: kept?.state,
        problemAt: kept?.problemAt,
      };
      if (pane && stored.runner?.pane === pane) {
        stored.runner.step = name;
        stored.lastSupervisedStep = { name, occurrence };
      }
      dropTaken(stored, name, taken);
      stored.stopped = undefined;
    });
  }

  /** Takes the notes a session of the open step `name` was resumed with; a note kept since they were read waits. */
  takeNotes(name: string, taken: string[]) {
    if (taken.length) this.change((stored) => dropTaken(stored, name, taken));
  }

  /** The id of the session `openStep` started, once its harness reports it. */
  recordSession(name: string, id: string) {
    this.changeStep(name, (step) => ({
      ...step,
      status: "open",
      changedAt: now(),
      ...(step?.session && { session: { ...step.session, id } }),
    }));
  }

  recordState(name: string, state: StepState, observed?: StepRecord) {
    this.change((stored) => {
      const step = stored.steps[name];
      if (observed && (step?.heldAt !== observed.heldAt || step?.occurrence !== observed.occurrence)) return false;
      const problemAt = state.is === "problem" ? (stored.runner?.since ?? step?.problemAt ?? now()) : undefined;
      stored.steps[name] = { status: "open", changedAt: now(), ...step, state, problemAt };
    });
  }

  tellHistory(name: string) {
    return tellStatus(this.stored, name);
  }

  acceptTell(target: TellTarget, words: string, stillReady: () => boolean) {
    const id = crypto.randomUUID();
    this.change((stored) => {
      if (!matchesTarget(stored, target) || !stillReady())
        throw new TaskError(
          `${target.step}'s opening changed while checking its session. Check its status and try again.`,
        );
      const step = stored.steps[target.step]!;
      if (step.answer && step.answer.outcome !== "open")
        throw new TaskError(`${target.step} has already been confirmed.`);
      if (processIsAlive(step.checkingAnswer)) step.freshAnswer = true;
      stored.tells ??= [];
      stored.tells.push({ id, at: now(), step: target.step, occurrence: target.occurrence, text: words });
    });
    return id;
  }

  claimTellAttempt(target: TellTarget, readyEvents: () => TellObservation[] | undefined) {
    let claimed: { ref: string; message: string } | undefined;
    this.change((stored) => {
      const events = readyEvents();
      if (!matchesTarget(stored, target) || !events) return false;
      const observations = observedAttempts(stored.tellAttempts, target.step, events);
      applyObservations(stored.tellAttempts, observations);
      claimed = claimWaitingTells(stored, target);
      return !!claimed || observations.size > 0;
    });
    return claimed;
  }

  resolveTellAttempt(name: string, ref: string, action: TellDecision, readEvents: () => TellObservation[]) {
    let result!: ReturnType<typeof decideAttempt>;
    this.change((stored) => {
      const attemptRef = ref.replace(/\/2$/, "");
      const attempt = stored.tellAttempts?.find((attempt) => attempt.ref === attemptRef && attempt.step === name);
      if (!attempt) throw new TaskError(`No tell attempt ${ref} was recorded for ${name}.`);
      const opening = stored.steps[name];
      if (opening?.status !== "open" || opening.occurrence !== attempt.occurrence)
        throw new TaskError(`Tell attempt ${ref} belongs to a previous opening of ${name}.`);
      const before = attempt.turn;
      applyObservations(stored.tellAttempts, observedAttempts([attempt], name, readEvents()));
      if (!before && attempt.turn && !attempt.endedAt && !attempt.decision)
        result = { problem: `Tell attempt ${ref} has since started turn ${attempt.turn}. Check its status.` };
      else result = decideAttempt(attempt, ref, action, now());
    });
    if (result.problem) throw new TaskError(result.problem);
    return result.message!;
  }

  tellReceipt(ref: string, result: { receipt: "queued" | "failed" | "uncertain"; problem?: string }) {
    this.change((stored) => {
      const attempt = stored.tellAttempts?.find((a) => a.ref === ref);
      if (!attempt) return false;
      Object.assign(attempt, result);
    });
  }

  matchTell(step: string, occurrence: string, launch: string, session: string, ref: string, message: string) {
    const attempt = this.stored.tellAttempts?.find(
      (a) =>
        a.ref === ref &&
        a.step === step &&
        a.occurrence === occurrence &&
        a.launch === launch &&
        a.session === session &&
        !a.turn,
    );
    if (!attempt) return;
    const ids = new Set(attempt.tells);
    const words = this.stored.tells?.filter((tell) => ids.has(tell.id)).map((tell) => tell.text) ?? [];
    if (message === tellMessage(ref, words)) return ref;
  }

  private reconciled = new Map<string, { events: TellObservation[]; count: number }>();

  reconcileOutstandingTells(read: (name: string) => TellObservation[]) {
    const steps = new Set<string>();
    for (const attempt of this.stored.tellAttempts ?? []) if (!attempt.endedAt) steps.add(attempt.step);
    for (const name of steps) this.reconcileTellEvents(name, read(name));
  }

  recoverTellAttempts(name: string, read: () => TellObservation[]) {
    if (!this.stored.tellAttempts?.some((attempt) => attempt.step === name && !attempt.endedAt)) return;
    this.change((stored) => {
      applyObservations(stored.tellAttempts, observedAttempts(stored.tellAttempts, name, read()));
      for (const attempt of stored.tellAttempts ?? []) {
        if (attempt.step === name && !attempt.endedAt) attempt.lostLaunch = true;
      }
    });
  }

  reconcileTellEvents(name: string, events: TellObservation[]) {
    const count = this.stored.tellAttempts?.length ?? 0;
    if (!count) return;
    const last = this.reconciled.get(name);
    const sameAttempts = last?.count === count;
    if (sameAttempts && last.events === events) return;
    const from = sameAttempts && last.events.length < events.length ? last.events.length : 0;
    this.reconciled.set(name, { events, count });
    const evidence = events
      .slice(from)
      .filter((e) => (e.event === "prompt" && e.ref) || (e.event === "turn-end" && e.turn) || e.event === "exit");
    if (!evidence.length) return;
    const updates = observedAttempts(this.stored.tellAttempts, name, evidence);
    if (updates.size) this.change((stored) => applyObservations(stored.tellAttempts, updates));
  }

  recordAnswer(
    name: string,
    outcome: AnswerOutcome,
    readEvents: () => TellObservation[],
    checkEvidence: () => string | null,
  ) {
    const occurrence = this.step(name)?.occurrence;
    let observed: Opening | undefined;
    let events: TellObservation[] | undefined;
    let deferred = false;
    this.change((stored) => {
      events = readEvents();
      applyObservations(stored.tellAttempts, observedAttempts(stored.tellAttempts, name, events));
      observed = targetedOpening(stored, name, occurrence);
      const step = stored.steps[name]!;
      if (outcome === "open") {
        step.answer = { outcome, at: now() };
        if (!observed.pendingTells) step.freshAnswer = undefined;
        step.checkingAnswer = undefined;
      } else if (observed.pendingTells) {
        step.freshAnswer = true;
        step.answer = undefined;
        deferred = true;
      } else {
        if (observed.checkingAnswer) throw new TaskError(`${name} already has an answer checking its evidence.`);
        step.checkingAnswer = process.pid;
      }
    });
    if (outcome === "open" || deferred) return deferred;
    try {
      const problem = checkEvidence();
      this.change((stored) => {
        const current = targetedOpening(stored, name, occurrence);
        if (current.checkingAnswer !== process.pid || !sameAnswer(current.answer, observed?.answer))
          throw new TaskError(`${name} already has a newer answer.`);
        const step = stored.steps[name]!;
        if (current.lastTell !== observed?.lastTell) {
          step.freshAnswer = true;
          step.answer = undefined;
          deferred = true;
        } else {
          if (current.heldAt !== observed?.heldAt || readEvents() !== events)
            throw new TaskError(`${name} changed while checking its evidence. Answer again for its current state.`);
          if (problem) throw new TaskError(`${name} is not finished: ${problem}.`);
          step.answer = { outcome, at: now() };
          step.freshAnswer = undefined;
        }
        step.checkingAnswer = undefined;
      });
    } catch (error) {
      this.change((stored) => {
        if (stored.steps[name]?.checkingAnswer !== process.pid) return false;
        stored.steps[name].checkingAnswer = undefined;
      });
      throw error;
    }
    return deferred;
  }

  setHold(
    name: string,
    occurrence: string | undefined,
    settings: Settings,
    liveRunner: Runner | undefined,
    stateOf: (progress: StepRecord, step: Step) => StepState,
  ): boolean {
    let changed = false;
    this.change((stored) => {
      const step = stored.steps[name];
      const workflow = resolveWorkflow(settings, stored.workflow, stored.profile);
      const configured = workflow.steps.find((candidate) => candidate.name === name);
      if (!configured || step?.status !== "open" || step.occurrence !== occurrence)
        throw new TaskError(`${name} is no longer the targeted open step.`);
      const active = openedStep(configured.step, step);
      if (active.mode !== "headless") throw new TaskError(`${name} is interactive.`);
      const runner = stored.runner;
      if (
        liveRunner &&
        (runner?.pane !== liveRunner.pane ||
          runner?.since !== liveRunner.since ||
          runner?.step !== name ||
          openSupervisedStep(stored) !== name)
      )
        throw new TaskError(`${name} has no live supervised runner.`);
      if (Boolean(step.heldAt) === Boolean(liveRunner)) return false;
      step.heldAt = liveRunner ? now() : undefined;
      step.state = stateOf(openingIn(stored, name)!, active);
      changed = true;
    });
    return changed;
  }

  finishStep(name: string, ready: (step: Opening | undefined) => boolean = () => true) {
    this.change((stored) => {
      const step = stored.steps[name];
      if (!ready(openingIn(stored, name))) return false;
      stored.steps[name] = {
        status: "done",
        changedAt: now(),
        ...(step?.session && { session: step.session }),
        ...(step?.answer && { answer: step.answer }),
      };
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
    let told = false;
    this.change((stored) => {
      const supervisor = stored.supervisor;
      if (!sameRecipient(supervisor, pane, session)) return;
      supervisor.told = condition;
      told = true;
    });
    return told;
  }

  get nextTellReport() {
    for (const attempt of this.stored.tellAttempts ?? []) {
      const outcome = nextTellOutcome(attempt);
      if (outcome) return { ...attempt, outcome, decisionRef: pendingDecisionRef(attempt) };
    }
    return undefined;
  }

  claimTellReport(pane: string, ref: string, outcome: TellOutcome, session?: string) {
    let claimed: { freshAnswer: boolean } | undefined;
    this.change((stored) => {
      const supervisor = stored.supervisor;
      if (!isSupervisor(supervisor, pane, session) || processIsAlive(stored.tellReporter)) return false;
      const attempt = stored.tellAttempts?.find((attempt) => attempt.ref === ref);
      if (!attempt || nextTellOutcome(attempt) !== outcome) return false;
      const opening = openingIn(stored, attempt.step);
      const freshAnswer = Boolean(
        opening?.freshAnswer &&
          opening.occurrence === attempt.occurrence &&
          canAskForAnswer(opening) &&
          opening.lastTell === attempt.tells.at(-1),
      );
      stored.tellReporter = process.pid;
      claimed = { freshAnswer };
    });
    return claimed;
  }

  finishTellReport(
    pane: string,
    ref: string,
    outcome: TellOutcome,
    delivered: boolean,
    session?: string,
    freshCondition?: string,
  ) {
    this.change((stored) => {
      const supervisor = stored.supervisor;
      if (stored.tellReporter !== process.pid) return false;
      stored.tellReporter = undefined;
      if (!delivered) return;
      const attempt = stored.tellAttempts?.find((attempt) => attempt.ref === ref);
      if (attempt) {
        const reported = Array.isArray(attempt.reported) ? attempt.reported : [];
        attempt.reported = [...reported, outcome];
      }
      if (freshCondition && sameRecipient(supervisor, pane, session)) supervisor.told = freshCondition;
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

  /** Gives `claim` the pane opened for it, unless a runner has taken the place since. */
  settleClaim(claim: Runner, pane: string) {
    this.change((stored) => {
      if (stored.runner?.since === claim.since && !stored.runner.pane) stored.runner = { pane, since: now() };
    });
  }

  /** Gives up `claim`, for which no pane is to be opened, unless a runner has taken the place since. */
  dropClaim(claim: Runner) {
    this.change((stored) => {
      if (stored.runner?.since === claim.since && !stored.runner.pane) stored.runner = undefined;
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

  /**
   * Adds a note for the next session of `step`, after any already waiting for
   * it. `blocked` sees the step as it is under the lock and returns why it
   * takes no note, which is thrown as a TaskError.
   */
  keepNote(step: string, note: string, blocked: (recorded: StepRecord | undefined) => string | null = () => null) {
    this.change((stored) => {
      const why = blocked(stored.steps[step]);
      if (why) throw new TaskError(why);
      stored.notes = { ...stored.notes, [step]: [...notesIn(stored, step), note] };
    });
  }

  /** Records the pane `step`'s session has been reopened in. Nothing else about the task changes. */
  recordReopened(step: string, pane: string) {
    this.change((stored) => {
      stored.reopened = { ...stored.reopened, [step]: pane };
    });
  }

  private changeStep(name: string, update: (step: StepRecord | undefined) => StepRecord) {
    this.change((stored) => {
      stored.steps[name] = update(stored.steps[name]);
    });
  }

  /**
   * Applies one change to the record as it is on disk, holding the lock, so a
   * change another process made meanwhile is kept. A change that throws writes
   * nothing. Returning false leaves the record as read.
   */
  private change<T>(apply: (stored: Stored) => T) {
    if (this.dryRun) {
      apply(this.stored);
      return;
    }
    withRecordLock(this.folder, () => {
      const stored = structuredClone(readStored(this.folder) ?? this.stored);
      if (apply(stored) !== false) writeStored(this.folder, stored);
      this.stored = stored;
    });
  }
}
