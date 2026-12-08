// The step progress module's one entrance: a step from open to done, its tells
// and its event log. Biome refuses imports of the folder's other files.

export { NOT_STARTED_AFTER_MS, scaled } from "./derive";
export {
  eventReader,
  type HookObservation,
  logObservation,
  permissionPromptReader,
  type StillRunning,
  stepEventReader,
} from "./log";
export {
  type AnswerOutcome,
  canAskForAnswer,
  openedStep,
  type StepState,
  type StoredStep,
} from "./stored";
export { type TaskStep, type TaskSteps, taskSteps } from "./task-steps";
export { type LiveTell, matchSubmission } from "./tell-transitions";
export type { TellReceipt, TellTarget } from "./tells";
export type { StepToken } from "./token";
export { PASS_INTERVAL_MS, type RunnerAction } from "./tracking";
