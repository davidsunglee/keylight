// One step of one task as the module's transitions and questions see it: the
// task record lent to the module, the step's event log, its configuration and
// its evidence check.

import type { ReviewsByBoundary } from "../../plugin/skills/review-loop/scripts/contracts";
import { TaskError } from "../errors";
import { missingEvidence, stepCwd } from "../evidence";
import { lendChange, lendSnapshot, type RecordedRun, type TaskRecord } from "../record";
import type { ResolvedStep, ResolvedWorkflow, Settings, Step } from "../settings";
import { type LogRead, logReader } from "./log";
import {
  openedStep,
  recordedSession,
  type StepWithTellProgress,
  type StoredProgress,
  type StoredStep,
  stepIn,
} from "./stored";
import { isTellObservation, reconcileAttempts } from "./tells";

/** The task a step belongs to, with the settings its caller last gave and the workflow they resolve. */
export interface StepOwner {
  readonly record: TaskRecord;
  readonly task: string;
  readonly settings: Settings;
  workflow(): ResolvedWorkflow;
}

export class StepContext {
  private readonly read: () => LogRead;
  private reconciled?: { size: number; events: number; attempts: number };

  constructor(
    private readonly owner: StepOwner,
    readonly name: string,
  ) {
    this.read = logReader(owner.record.folder, name);
  }

  get record() {
    return this.owner.record;
  }

  get settings() {
    return this.owner.settings;
  }

  get folder() {
    return this.record.folder;
  }

  /** The step's log, parsed again only once it has grown. */
  log(): LogRead {
    return this.read();
  }

  /** This process's snapshot of the record. */
  progress(): StoredProgress {
    return lendSnapshot<StoredProgress>(this.record);
  }

  /** The step with its tells' progress, as this process last read the record. */
  current(): StepWithTellProgress | undefined {
    return stepIn(this.progress(), this.name);
  }

  change<T>(apply: (stored: StoredProgress, run: RecordedRun) => T): T {
    return lendChange(this.record, apply);
  }

  configured(): ResolvedStep {
    const workflow = this.owner.workflow();
    const step = workflow.steps.find((candidate) => candidate.name === this.name);
    if (!step) throw new TaskError(`"${this.name}" is not a step of the ${workflow.workflow} workflow.`);
    return step;
  }

  /** The step as configured, with the session mode `step` opened with while it is open. */
  opened(step: StoredStep | undefined): Step {
    return openedStep(this.configured().step, recordedSession(step));
  }

  /**
   * What the step should have left behind and has not, or null when it is all
   * there, with `reviews` the reviews it started as one read saw them.
   */
  missingEvidence(step: Step, reviews: ReviewsByBoundary | undefined): string | null {
    const { folder, settings, record } = this;
    const { task } = this.owner;
    return missingEvidence(this.name, step, { task, folder, settings, record }, stepCwd(step, record), reviews);
  }

  /**
   * Folds what the log observed into the step's unended submission attempts,
   * scanning only what it logged since the last time and writing only when
   * something changed.
   */
  reconcile() {
    const attempts = this.progress().tellAttempts;
    if (!attempts?.some((attempt) => attempt.step === this.name && !attempt.endedAt)) return;
    const log = this.log();
    const last = this.reconciled;
    const sameAttempts = last?.attempts === attempts.length;
    if (sameAttempts && last.size === log.size) return;
    const from = sameAttempts && last.events < log.events.length ? last.events : 0;
    this.reconciled = { size: log.size, events: log.events.length, attempts: attempts.length };
    const evidence = log.events.slice(from).filter(isTellObservation);
    if (!evidence.length) return;
    this.change(({ tellAttempts }) =>
      reconcileAttempts(tellAttempts, this.name, tellAttempts?.length === attempts.length ? evidence : log.events),
    );
  }
}
