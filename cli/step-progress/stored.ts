import type { ReviewsByBoundary } from "../../plugin/skills/review-loop/scripts/contracts";
import { TaskError } from "../errors";
import { processIsAlive } from "../record";
import type { LaunchSettings, Step } from "../settings";
import { type RecipientTellState, recipientTellState, type StepTellSummary, stepTellSummary } from "./tell-state";
import type { TellHistory } from "./tells";

export const now = () => new Date().toISOString();

export interface StepSession {
  harness: LaunchSettings["harness"];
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
interface StepAnswer {
  outcome: AnswerOutcome;
  at: string;
}

export function sameAnswer(a: StepAnswer | undefined, b: StepAnswer | undefined) {
  return a?.outcome === b?.outcome && a?.at === b?.at;
}

export interface WithdrawnDelivery {
  /** The event log prefix whose delivery and clean exit no longer stand. */
  eventCount: number;
  exitedLaunch?: string;
  /** When the person had last sent the step back as the first tell since the occurrence's latest delivery was accepted. Only a delivery after it is withdrawn, whatever they answer later. */
  sentBackAt?: string;
}

export interface StoredStep {
  status: "open" | "done";
  changedAt: string;
  /** Identifies this occurrence of the step across runner and session replacements. */
  occurrence?: string;
  sessionMode?: Pick<Step, "mode" | "confirm">;
  session?: StepSession;
  state?: StepState;
  /** Identifies the run that reported the current problem. */
  problemAt?: string;
  /** Kept once the step is done, to say whether the person's answer ended it. */
  answer?: StepAnswer;
  heldAt?: string;
  withdrawnDelivery?: WithdrawnDelivery;
  freshAnswer?: true;
  /** The process checking the evidence for an affirmative answer. */
  checkingAnswer?: number;
}

/**
 * The step progress module's typing of .keylight.json: whole steps and their
 * tells. The task record writes the supervisor's tell decisions, which this
 * side only reads.
 */
export interface StoredProgress extends TellHistory {
  steps: Record<string, StoredStep>;
  /** The current review of each boundary, by the step that started it, which outlives the step's occurrences. */
  reviews?: Partial<Record<string, ReviewsByBoundary>>;
  /** The wait process delivering a tell report to the supervisor. */
  tellReporter?: number;
  readonly supervisor?: { readonly tellDecisions?: Readonly<Record<string, string | readonly string[]>> };
}

/** The tells for the step's session, and the summary of every tell for the occurrence, whoever it is for. */
type TellProgress = RecipientTellState & StepTellSummary;
export type StepWithTellProgress = StoredStep & TellProgress & { reviews?: ReviewsByBoundary };

export type StepProgress = Pick<
  StoredStep,
  "answer" | "heldAt" | "occurrence" | "freshAnswer" | "checkingAnswer" | "withdrawnDelivery"
> &
  TellProgress;

export function canAskForAnswer(progress?: StepProgress): boolean {
  return (
    !progress?.pendingTells && !progress?.checkingAnswer && (!progress?.answer || progress.answer.outcome === "open")
  );
}

/** The step's recorded session, with the session mode it opened with while the step is open. */
export interface RecordedSession extends StepSession {
  sessionMode?: StoredStep["sessionMode"];
}

export function recordedSession(step: StoredStep | undefined): RecordedSession | undefined {
  if (!step?.session) return undefined;
  const sessionMode = step.status === "open" ? step.sessionMode : undefined;
  return { ...step.session, ...(sessionMode && { sessionMode }) };
}

/** The step as configured, with the session mode its open session opened with. */
export function openedStep(step: Step, session: Pick<RecordedSession, "sessionMode"> | undefined): Step {
  const opened = session?.sessionMode;
  return opened ? { ...step, mode: opened.mode, confirm: opened.confirm } : step;
}

/** The boundary the step's numbered review covers, or covered before another review superseded it. */
export function reviewBoundary(stored: StoredProgress, step: string, reviewNumber: number) {
  return Object.values(stored.reviews?.[step] ?? {}).find(
    (review) => review?.reviewNumber === reviewNumber || review?.superseded?.includes(reviewNumber),
  )?.boundary;
}

/** Whether the numbered review is one a prompt can still reach: the current review of its boundary, and not clean. */
export function reviewStillOpen(reviews: ReviewsByBoundary | undefined, reviewNumber: number) {
  return Object.values(reviews ?? {}).some(
    (review) => review?.reviewNumber === reviewNumber && review.current.accepted?.verdict !== "clean",
  );
}

/** Step `name` with its tells' progress and the reviews it started. An answer check whose process has gone no longer counts. */
export function stepIn(stored: StoredProgress, name: string): StepWithTellProgress | undefined {
  let step: StepWithTellProgress | undefined = stored.steps[name];
  if (step?.checkingAnswer && !processIsAlive(step.checkingAnswer)) step = { ...step, checkingAnswer: undefined };
  const reviews = stored.reviews?.[name];
  if (step && reviews) step = { ...step, reviews };
  if (step?.status !== "open" || !stored.tells?.length || !step.occurrence) return step;
  const { occurrence } = step;
  return {
    ...step,
    ...recipientTellState(stored, { step: name, occurrence }),
    ...stepTellSummary(stored, name, occurrence, (reviewNumber) => reviewStillOpen(reviews, reviewNumber)),
  };
}

export function targetedStep(stored: StoredProgress, name: string, occurrence: string | undefined) {
  const current = stepIn(stored, name);
  if (current?.status !== "open" || current.occurrence !== occurrence)
    throw new TaskError(`${name} is no longer the targeted open step.`);
  return current;
}

/** The step as recorded. An older task record can still cache a hold inferred from prompts, which no longer counts. */
export function recordedStep(stored: StoredProgress, name: string): StepWithTellProgress | undefined {
  const step = stepIn(stored, name);
  return step?.state?.is === "held" && !step.heldAt ? { ...step, state: undefined } : step;
}

/** A concluded step keeps its session, to reopen, and the answer that ended it. */
export function concluded(step: StoredStep | undefined): StoredStep {
  return {
    status: "done",
    changedAt: now(),
    ...(step?.session && { session: step.session }),
    ...(step?.answer && { answer: step.answer }),
  };
}
