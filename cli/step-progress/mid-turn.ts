// Tells passed to a busy turn by its own hooks, rather than submitted as a
// prompt once the session is idle: the claim a top-level hook makes after a
// tool batch or at the turn's Stop, and the acknowledgement, which the step's
// session gives by command and a reviewer by writing a file. The hook process
// makes the claim under the record's lock before it prints the words, so a
// competing hook, runner or resume sees it even if the hook dies.

import {
  acknowledgementFileName,
  findingsFileName,
  type Review,
  type ReviewerObservation,
  tellBlocks,
} from "../../plugin/skills/review-loop/scripts/contracts";
import { TaskError } from "../errors";
import { lendChange, TaskRecord } from "../record";
import { eventReader, openTurn, type StepEvent } from "./log";
import { now, type StoredProgress } from "./stored";
import { awaitingResend, type TellRecipient, unclaimedTells, unsettledAttempts } from "./tell-state";
import { acknowledgeCommand, newAttemptRef, type Tell, type TellAttempt } from "./tells";

/** A top-level hook in a busy turn that can carry tells: after a tool batch, or at the turn's Stop. */
export interface TurnHook {
  hook: "tool" | "stop";
  session: string;
  /** The turn as the harness names it: Claude Code's prompt ID or Codex's turn ID. */
  turn: string;
  capacity: { unit: "utf16" | "utf8"; limit: number };
}

/** The launch a hook process reports from, as the runner named it in the session's environment. */
interface HookLaunch {
  occurrence?: string;
  launch?: string;
}

/** What a batch's message says to do: acknowledge it first, then what follows from the words. */
interface BatchSteps {
  for: string;
  acknowledge: string;
  after: (them: string) => string;
}

/** The batch as one block of context: what it is and what to do first, then each tell's exact words. */
function midTurnMessage(ref: string, words: string[], steps: BatchSteps) {
  const them = words.length === 1 ? "it" : "them";
  const intro = [
    `Keylight tell attempt ${ref}: the person sent ${words.length === 1 ? "an instruction" : `${words.length} instructions`} for ${steps.for} while you were working.`,
    `Before anything else, ${steps.acknowledge}.`,
    `Then follow ${them} as the person's own words, given exactly between the tell lines below.`,
    steps.after(them),
  ].join(" ");
  return [intro, ...tellBlocks(ref, words)].join("\n\n");
}

const sessionSteps = (ref: string): BatchSteps => ({
  for: "this step",
  acknowledge: `run \`${acknowledgeCommand(ref)}\``,
  after: (them) =>
    `Once you have addressed ${them}, run \`keylight step deliver\` again, even if you delivered before.`,
});

/** A reviewer acknowledges by writing a file, since its only writable place is its launch's private directory. */
const reviewerSteps = (ref: string, writable: string, request: string): BatchSteps => ({
  for: "this review",
  acknowledge: `write the reference ${ref} to ${writable}/${acknowledgementFileName(ref)} in a single write with your file-writing tool`,
  after: (them) =>
    `Your findings for this round must take ${them} into account: write them whole to ${writable}/${findingsFileName(request)}, even if you wrote findings before, then end your turn.`,
});

/** Whether the message fits what the hook can pass whole. */
function fits(message: string, { unit, limit }: TurnHook["capacity"]) {
  return (unit === "utf8" ? Buffer.byteLength(message) : message.length) <= limit;
}

/** The latest launch of the occurrence, with the pane it ran in, unless it has exited. */
function liveLaunch(events: StepEvent[], occurrence: string) {
  let latest: Extract<StepEvent, { event: "launch" }> | undefined;
  let exited = false;
  for (const event of events) {
    if (event.occurrence !== occurrence) continue;
    if (event.event === "launch") {
      latest = event;
      exited = false;
    } else if (event.event === "exit" && event.launch === latest?.launch) exited = true;
  }
  return exited ? undefined : latest;
}

/** An attempt this turn already carries: acknowledged in it, or an idle submission that started it. */
function carriedBy(attempt: TellAttempt, turn: string) {
  if (awaitingResend(attempt) || attempt.lostLaunch) return false;
  if (attempt.hook) return !!attempt.acknowledgedAt && attempt.turn === turn;
  return (attempt.prompt ?? attempt.turn) === turn;
}

/** Whether `hook` reaches the open step's foreground turn, from the runner that started its launch. */
function reachesForeground(
  stored: StoredProgress,
  runner: { pane?: string; step?: string } | undefined,
  name: string,
  point: TurnHook & Required<HookLaunch>,
  events: StepEvent[],
) {
  const step = stored.steps[name];
  if (step?.status !== "open" || step.occurrence !== point.occurrence || step.session?.id !== point.session)
    return false;
  const launched = liveLaunch(events, point.occurrence);
  if (!launched || launched.launch !== point.launch || !runner?.pane || launched.pane !== runner.pane) return false;
  return openTurn(events, point) === point.turn;
}

/** The recipient's waiting batch this turn may take: every unclaimed tell targets it, and nothing before it is unsettled. */
function waitingFor(stored: StoredProgress, recipient: TellRecipient, turn: string): Tell[] | undefined {
  if (!unsettledAttempts(stored, recipient).every((attempt) => carriedBy(attempt, turn))) return undefined;
  const waiting = unclaimedTells(stored, recipient);
  return waiting.length && waiting.every((tell) => tell.target === turn) ? waiting : undefined;
}

/** Records the batch's claim for the turn the hook fired in, and returns its message, unless it cannot carry the whole message. */
function claimBatch(
  stored: StoredProgress,
  recipient: TellRecipient,
  point: TurnHook & { launch: string },
  steps: (ref: string) => BatchSteps,
  extra: Partial<TellAttempt> = {},
) {
  const waiting = waitingFor(stored, recipient, point.turn);
  if (!waiting) return undefined;
  const ref = newAttemptRef(stored, waiting);
  const words = waiting.map((tell) => tell.text);
  const message = midTurnMessage(ref, words, steps(ref));
  if (!fits(message, point.capacity)) return undefined;
  stored.tellAttempts ??= [];
  stored.tellAttempts.push({
    ref,
    ...recipient,
    launch: point.launch,
    session: point.session,
    tells: waiting.map((tell) => tell.id),
    at: now(),
    hook: point.hook,
    target: point.turn,
    ...extra,
  });
  return { ref, message };
}

/**
 * Claims the step's waiting tells for the busy turn `hook` fired in, when
 * the whole message fits what that hook can carry. Refused for any other
 * occurrence, runner, launch, session or turn, and at a second Stop of a
 * turn already continued. Returns the message for the hook to print.
 */
export function passToTurn(
  folder: string,
  name: string,
  point: TurnHook & HookLaunch,
): { ref: string; message: string } | undefined {
  const { occurrence, launch } = point;
  const record = occurrence && launch ? TaskRecord.open(folder) : null;
  if (!record || !occurrence || !launch) return;
  const read = eventReader(folder, name);
  let passed: { ref: string; message: string } | undefined;
  lendChange(record, (stored: StoredProgress, run) => {
    const events = read();
    if (run.openSupervisedStep() !== name || run.runner?.step !== name) return false;
    if (!reachesForeground(stored, run.runner, name, { ...point, occurrence, launch }, events)) return false;
    if (point.hook === "stop" && continued(events, point)) return false;
    passed = claimBatch(stored, { step: name, occurrence }, { ...point, launch }, sessionSteps);
    return !!passed;
  });
  return passed;
}

/** Whether a Stop already continued the turn. */
function continued(events: StepEvent[], { session, turn, launch }: TurnHook & HookLaunch) {
  return events.some(
    (event) =>
      event.event === "tell-continue" && event.launch === launch && event.session === session && event.turn === turn,
  );
}

/**
 * `keylight step ack REF`, run by the session as its first act on a
 * mid-turn batch: proof the whole batch reached the turn it targeted, while
 * that turn is still the session's foreground turn.
 */
export function acknowledgeAttempt(
  folder: string,
  name: string,
  { occurrence, launch, session }: HookLaunch & { session?: string },
  ref: string,
): string {
  const record = TaskRecord.open(folder);
  if (!record) throw new TaskError(`No tell attempt ${ref} was passed to ${name}.`);
  const read = eventReader(folder, name);
  let said = "";
  lendChange(record, (stored: StoredProgress) => {
    const attempt = stored.tellAttempts?.find(
      (candidate) =>
        candidate.ref === ref &&
        candidate.hook &&
        candidate.step === name &&
        candidate.reviewNumber === undefined &&
        candidate.occurrence === occurrence &&
        candidate.launch === launch &&
        candidate.session === session,
    );
    if (!attempt) throw new TaskError(`No tell attempt ${ref} was passed to this session of ${name}.`);
    if (attempt.acknowledgedAt) {
      said = `Tell attempt ${ref} is already acknowledged.`;
      return false;
    }
    if (!acknowledge(attempt, openTurn(read(), { occurrence, launch, session })))
      throw new TaskError(
        `Tell attempt ${ref}'s turn has ended or the person has decided on it, so this cannot acknowledge it.`,
      );
    said = `Acknowledged tell attempt ${ref}. Follow its instructions now.`;
  });
  return said;
}

/** Marks a mid-turn attempt received, while the turn it was passed into is the recipient's open one and nobody decided on it. */
function acknowledge(attempt: TellAttempt, open: string | undefined) {
  const target = attempt.target!;
  const decision = attempt.turnEndDecision ?? attempt.decision;
  const pursued = !attempt.receipt && decision?.action !== "dismiss" && !decision?.resendRef;
  if (!pursued || open !== target) return false;
  attempt.acknowledgedAt = now();
  attempt.turn = target;
  // The turn its watch lost is still the recipient's open turn.
  attempt.lostLaunch = undefined;
  const resend = awaitingResend(attempt);
  if (resend) resend.following = true;
  return true;
}

/**
 * The turn a native reviewer's last prompt opened in its launch and
 * conversation, until the turn ends or is interrupted. A Stop that passed
 * tells keeps it open.
 */
export function openReviewerTurn(observations: ReviewerObservation[], launch: string, session: string) {
  let open: string | undefined;
  for (const observation of observations) {
    if (observation.launch !== launch || observation.session !== session) continue;
    if (observation.event === "prompt") open = observation.turn;
    else if (observation.turn === open && (observation.event === "turn-end" || observation.event === "interrupt"))
      open = undefined;
  }
  return open;
}

/** A reviewer's hook in its busy turn, in the launch and private directory its review recorded. */
export type ReviewerTurnHook = TurnHook & { launch: string; writable: string };

/**
 * Claims the tells waiting for the review's reviewer for the busy turn its
 * hook fired in: the review's current launch and conversation, a round still
 * open, and the turn its log shows open. Refused at a second Stop of a turn
 * already continued. The message names the round's current request.
 */
export function passToReviewer(
  stored: StoredProgress,
  recipient: Required<TellRecipient>,
  review: Review,
  point: ReviewerTurnHook,
  observations: ReviewerObservation[],
) {
  const launch = review.current.launch;
  const session = launch?.conversation ?? review.conversation;
  if (!launch?.pane || launch.launchId !== point.launch || review.current.accepted) return undefined;
  if (session && session !== point.session) return undefined;
  if (openReviewerTurn(observations, point.launch, point.session) !== point.turn) return undefined;
  const ownStop = (each: ReviewerObservation) =>
    each.event === "tell-continue" && each.launch === point.launch && each.turn === point.turn;
  if (point.hook === "stop" && observations.some(ownStop)) return undefined;
  const request = review.current.requestId;
  return claimBatch(stored, recipient, point, (ref) => reviewerSteps(ref, point.writable, request), { request });
}

/**
 * A reviewer's write of an attempt's acknowledgement file, in a turn still
 * open in the review's log: proof the whole batch reached its conversation.
 * Written in the turn the batch was passed into, it acknowledges the attempt
 * there. Written in a later turn of the same launch, while the person has
 * yet to decide on the attempt, it settles the uncertain receipt the passed
 * turn's end left, and the attempt follows the later turn instead. Returns
 * whether it acknowledged one.
 */
export function acknowledgeReviewerAttempt(
  stored: StoredProgress,
  recipient: Required<TellRecipient>,
  written: Extract<ReviewerObservation, { event: "acknowledgement" }>,
  observations: ReviewerObservation[],
) {
  const attempt = stored.tellAttempts?.find(
    (candidate) =>
      candidate.ref === written.ref &&
      candidate.hook &&
      candidate.step === recipient.step &&
      candidate.occurrence === recipient.occurrence &&
      candidate.reviewNumber === recipient.reviewNumber &&
      candidate.launch === written.launch &&
      candidate.session === written.session,
  );
  if (!attempt || attempt.acknowledgedAt) return false;
  const open = openReviewerTurn(observations, written.launch, written.session);
  if (open !== written.turn) return false;
  return open === attempt.target ? acknowledge(attempt, open) : acknowledgeLater(attempt, open);
}

/** Settles a mid-turn attempt whose passed turn ended unacknowledged as received in `turn`, a later one, unless anybody decided on it. */
function acknowledgeLater(attempt: TellAttempt, turn: string) {
  if (attempt.turn || attempt.decision || attempt.turnEndDecision) return false;
  attempt.acknowledgedAt = now();
  attempt.turn = turn;
  attempt.lostLaunch = undefined;
  attempt.receipt = undefined;
  attempt.problem = undefined;
  return true;
}
