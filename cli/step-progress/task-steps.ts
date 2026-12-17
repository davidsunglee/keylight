// The module's handles: one per task record, handing out one per step. Every
// transition and question on a step goes through its handle, which holds the
// step's configuration, its log reader and what has been reconciled.

import { lendSnapshot, type TaskRecord } from "../record";
import type { ResolvedWorkflow, Settings } from "../settings";
import { StepContext, type StepOwner } from "./context";
import {
  lastLaunch,
  type PermissionPrompt,
  permissionPromptIn,
  stepCondition,
  stepFacts,
  stepSession,
  stepStatus,
  unendedLaunches,
} from "./questions";
import {
  acceptReviewerTell,
  type ReviewCaller,
  type ReviewerTellRoute,
  resolveReviewerRoute,
  stepReviews,
} from "./reviews";
import { type AnswerOutcome, reviewBoundary, type StepSession, type StepState, type StoredProgress } from "./stored";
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
  resolveTellRoute,
  type SupervisorIdentity,
} from "./tell-transitions";
import { type LiveTellTarget, nextTellReport, type TellDecision, type TellOutcome, type TellReceipt } from "./tells";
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

  track(seen: { sessionRunning: boolean }) {
    return track(this.ctx, seen);
  }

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

  /**
   * The reviews the live session of `occurrence` starts, which its evidence
   * then requires. Under supervision `caller` must be the step's live launch.
   */
  reviews(occurrence: string, caller?: ReviewCaller) {
    return stepReviews(this.ctx, occurrence, caller);
  }

  /** Where a tell would go now, with the token to accept it by once the caller has checked the target is ready. */
  resolveTellRoute() {
    return resolveTellRoute(this.ctx);
  }

  acceptTell(token: StepToken, words: string, ready?: LiveTellTarget) {
    return acceptTell(this.ctx, token, words, ready);
  }

  /** The current review of `boundary` a tell for its reviewer would reach, for the caller to check its pane. */
  resolveReviewerRoute(boundary: string) {
    return resolveReviewerRoute(this.ctx, boundary);
  }

  /** Accepts a tell for the reviewer `route` reaches, which wins over a verdict not yet accepted. */
  acceptReviewerTell(route: ReviewerTellRoute, words: string) {
    return acceptReviewerTell(this.ctx, route, words);
  }

  claimSubmission(token: StepToken, target: LiveTellTarget) {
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

  /** Whether the step is absent, open or done, as this process last read the record. */
  status() {
    return stepStatus(this.ctx);
  }

  /** The step's recorded session, with the session mode it opened with while open. */
  session() {
    return stepSession(this.ctx);
  }

  lastLaunch() {
    return lastLaunch(this.ctx);
  }

  /** What the supervisor needs to hear about the open step, from the state its runner cached. */
  condition() {
    return stepCondition(this.ctx);
  }

  facts() {
    return stepFacts(this.ctx);
  }

  unendedLaunches() {
    return unendedLaunches(this.ctx);
  }
}

/** The steps of one task, over one task record. */
export class TaskSteps implements StepOwner {
  private readonly entries = new Map<string, { context: StepContext; handle: TaskStep }>();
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

  private entry(name: string) {
    let entry = this.entries.get(name);
    if (!entry) {
      const context = new StepContext(this, name);
      entry = { context, handle: new TaskStep(context) };
      this.entries.set(name, entry);
    }
    return entry;
  }

  /** The same handle each time. Reads nothing. */
  step(name: string): TaskStep {
    return this.entry(name).handle;
  }

  /**
   * Folds what each step's log observed into its unended submission
   * attempts. A reader reconciles before its first read, since a write here
   * replaces this process's snapshot of the record.
   */
  reconcile() {
    const steps = new Set<string>();
    for (const attempt of lendSnapshot<StoredProgress>(this.record).tellAttempts ?? [])
      if (!attempt.endedAt) steps.add(attempt.step);
    for (const name of steps) this.entry(name).context.reconcile();
  }

  /**
   * The next tell outcome the supervisor has not heard, once every step's
   * unended attempts are reconciled, with the boundary of the review whose
   * reviewer it went to.
   */
  nextTellReport() {
    this.reconcile();
    const stored = lendSnapshot<StoredProgress>(this.record);
    const report = nextTellReport(stored);
    const boundary = report?.reviewNumber !== undefined && reviewBoundary(stored, report.step, report.reviewNumber);
    return report && { ...report, ...(boundary && { boundary }) };
  }

  /**
   * The earliest confirmed permission prompt across the steps the record has
   * opened that follows the one `reported` names for its step, even if its
   * step has since moved on.
   */
  nextPermissionPrompt(reported: Readonly<Record<string, string>>): PermissionPrompt | undefined {
    let earliest: PermissionPrompt | undefined;
    for (const name of this.record.recordedSteps()) {
      const next = permissionPromptIn(this.entry(name).context.log().events, name, reported[name]);
      if (next && (!earliest || next.at < earliest.at)) earliest = next;
    }
    return earliest;
  }

  claimTellReport(supervisor: SupervisorIdentity, ref: string, outcome: TellOutcome) {
    return claimTellReport(this.record, supervisor, ref, outcome);
  }

  finishTellReport(supervisor: SupervisorIdentity, claimed: ClaimedTellReport, delivered: boolean) {
    finishTellReport(this.record, supervisor, claimed, delivered);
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
