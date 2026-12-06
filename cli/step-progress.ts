import type { tellProgress } from "../core/tells";
import type { Launch, Step } from "./settings";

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
  withdrawnDelivery?: WithdrawnDelivery;
  freshAnswer?: true;
  /** The process checking the evidence for an affirmative answer. */
  checkingAnswer?: number;
}

type TellProgress = ReturnType<typeof tellProgress>;
export type Opening = StepRecord & TellProgress;

export type StepProgress = Pick<
  StepRecord,
  "answer" | "heldAt" | "occurrence" | "freshAnswer" | "checkingAnswer" | "withdrawnDelivery"
> &
  TellProgress;

export function canAskForAnswer(opening?: StepProgress): boolean {
  return !opening?.pendingTells && !opening?.checkingAnswer && (!opening?.answer || opening.answer.outcome === "open");
}

export function openedStep(step: Step, record: StepRecord | undefined): Step {
  const session = record?.status === "open" ? record.sessionMode : undefined;
  return session ? { ...step, mode: session.mode, confirm: session.confirm } : step;
}
