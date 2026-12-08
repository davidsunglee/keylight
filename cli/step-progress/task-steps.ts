// The module's handles: one per task record, handing out one per step. Every
// transition and question on a step goes through its handle, which holds the
// step's configuration, its log reader and what has been reconciled.

import { lendSnapshot, type TaskRecord } from "../record";
import type { ResolvedWorkflow, Settings } from "../settings";
import { StepContext, type StepOwner } from "./context";
import { type AnswerOutcome, recordedStep, type StepSession, type StepState, type StoredProgress } from "./stored";
import {
  acceptTell,
  type ClaimedTellReport,
  checkResumeTurn,
  claimResumeSubmission,
  claimSubmission,
  claimTellReport,
  decideSubmission,
  finishTellReport,
  recordReceipt,
  type SupervisorIdentity,
  tellRoute,
  unendedLaunches,
} from "./tell-transitions";
import {
  nextTellReport,
  type TellDecision,
  type TellOutcome,
  type TellReceipt,
  type TellTarget,
  tellStatus,
} from "./tells";
import type { StepToken } from "./token";
import { recover, track } from "./tracking";
import {
  answer,
  checkEvidence,
  conclude,
  deliver,
  finish,
  hold,
  holdTarget,
  type OpenOptions,
  open,
  recordSession,
  recordState,
  release,
} from "./transitions";

/** One step of the task, which may be absent, open or done. */
export class TaskStep {
  constructor(private readonly ctx: StepContext) {}

  get name() {
    return this.ctx.name;
  }

  /** Opens the step in `session`, in a manual or supervised run, and returns its occurrence. */
  open(session: StepSession, options?: OpenOptions) {
    return open(this.ctx, session, options);
  }

  recordSession(id: string, occurrence: string | undefined) {
    recordSession(this.ctx, id, occurrence);
  }

  /** Caches the open step's state; false when the step is not open. */
  recordState(state: StepState) {
    return recordState(this.ctx, state);
  }

  /** The runner's pass over the step. */
  track(seen: { sessionRunning: boolean }) {
    return track(this.ctx, seen);
  }

  /** How a runner starts on the step. */
  recover(start: { fresh: boolean; resumeId?: string }) {
    return recover(this.ctx, start);
  }

  checkEvidence(occurrence: string | undefined) {
    return checkEvidence(this.ctx, occurrence);
  }

  finish(token: StepToken) {
    return finish(this.ctx, token);
  }

  conclude(token: StepToken) {
    return conclude(this.ctx, token);
  }

  answer(outcome: AnswerOutcome) {
    return answer(this.ctx, outcome);
  }

  holdTarget() {
    return holdTarget(this.ctx);
  }

  hold(token: StepToken, alive: boolean) {
    return hold(this.ctx, token, alive);
  }

  release() {
    return release(this.ctx);
  }

  deliver(by: { session?: string; occurrence?: string; launch?: string }) {
    return deliver(this.ctx, by);
  }

  tellRoute() {
    return tellRoute(this.ctx);
  }

  acceptTell(token: StepToken, words: string, ready?: TellTarget) {
    return acceptTell(this.ctx, token, words, ready);
  }

  claimSubmission(token: StepToken, target: TellTarget) {
    return claimSubmission(this.ctx, token, target);
  }

  claimResumeSubmission(token: StepToken, resumed: { launch: string; after: string }) {
    return claimResumeSubmission(this.ctx, token, resumed);
  }

  recordReceipt(ref: string, receipt: TellReceipt) {
    recordReceipt(this.ctx, ref, receipt);
  }

  checkResumeTurn(ref: string) {
    checkResumeTurn(this.ctx, ref);
  }

  decideSubmission(ref: string, action: TellDecision) {
    return decideSubmission(this.ctx, ref, action);
  }

  unendedLaunches() {
    return unendedLaunches(this.ctx);
  }

  /** The step as recorded, with its tells' progress, its submission attempts reconciled first. */
  recorded() {
    this.ctx.reconcile();
    return recordedStep(this.ctx.progress(), this.ctx.name);
  }

  /** Each tell for the step and how its latest submission attempt went. */
  tellHistory() {
    this.ctx.reconcile();
    return tellStatus(this.ctx.progress(), this.ctx.name);
  }
}

/** The steps of one task, over one task record. */
export class TaskSteps implements StepOwner {
  private readonly handles = new Map<string, TaskStep>();
  private resolved?: ResolvedWorkflow;

  constructor(
    readonly record: TaskRecord,
    readonly task: string,
    private given: Settings,
  ) {}

  get settings() {
    return this.given;
  }

  /**
   * The task's workflow as resolved once for the settings given, so another
   * process retargeting the record leaves a run's steps configured as it began.
   */
  workflow(): ResolvedWorkflow {
    this.resolved ??= this.record.resolved(this.given);
    return this.resolved;
  }

  /** Takes the settings a caller gives, with the workflow it resolved from them, if it has one. */
  configure(settings: Settings, workflow: ResolvedWorkflow | undefined) {
    if (settings === this.given && !workflow) return;
    this.given = settings;
    this.resolved = workflow;
  }

  /** The same handle each time. Reads nothing. */
  step(name: string): TaskStep {
    let handle = this.handles.get(name);
    if (!handle) {
      handle = new TaskStep(new StepContext(this, name));
      this.handles.set(name, handle);
    }
    return handle;
  }

  /** The next tell outcome the supervisor has not heard, once every step's unended attempts are reconciled. */
  nextTellReport() {
    const steps = new Set<string>();
    for (const attempt of lendSnapshot<StoredProgress>(this.record).tellAttempts ?? [])
      if (!attempt.endedAt) steps.add(attempt.step);
    for (const name of steps) this.step(name).recorded();
    return nextTellReport(lendSnapshot<StoredProgress>(this.record));
  }

  claimTellReport(supervisor: SupervisorIdentity, ref: string, outcome: TellOutcome) {
    return claimTellReport(this.record, supervisor, ref, outcome);
  }

  finishTellReport(
    supervisor: SupervisorIdentity,
    claimed: ClaimedTellReport,
    delivered: boolean,
    freshCondition?: string,
  ) {
    finishTellReport(this.record, supervisor, claimed, delivered, freshCondition);
  }
}

const tasks = new WeakMap<TaskRecord, TaskSteps>();

/**
 * The steps of the task `record` holds, the same object for the same record,
 * configured by the settings and workflow given last: a long run reads its
 * settings again. Reads nothing.
 */
export function taskSteps(
  record: TaskRecord,
  { task, settings, workflow }: { task: string; settings: Settings; workflow?: ResolvedWorkflow },
): TaskSteps {
  const steps = tasks.get(record) ?? new TaskSteps(record, task, settings);
  steps.configure(settings, workflow);
  tasks.set(record, steps);
  return steps;
}
