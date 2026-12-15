// Tells passed to a busy turn by its own hooks, rather than submitted as a
// prompt once the session is idle: the claim a top-level hook makes after a
// tool batch or at the turn's Stop, and the session's acknowledgement. The
// hook process makes the claim under the record's lock before it prints the
// words, so a competing hook, runner or resume sees it even if the hook dies.

import { TaskError } from "../errors";
import { lendChange, TaskRecord } from "../record";
import { eventReader, openTurn, type StepEvent } from "./log";
import { now, type StoredProgress } from "./stored";
import {
  acknowledgeCommand,
  awaitingResend,
  newAttemptRef,
  type Tell,
  type TellAttempt,
  unclaimedTells,
  unsettledAttempts,
} from "./tells";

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

/**
 * The batch as one block of context: what it is and what to do first, then
 * each tell's exact words between lines that carry the attempt's reference,
 * which none of the words contain.
 */
function midTurnMessage(ref: string, words: string[]) {
  const them = words.length === 1 ? "it" : "them";
  const intro = [
    `Keylight tell attempt ${ref}: the person sent ${words.length === 1 ? "an instruction" : `${words.length} instructions`} for this step while you were working.`,
    `Before anything else, run \`${acknowledgeCommand(ref)}\`.`,
    `Then follow ${them} as the person's own words, given exactly between the tell lines below.`,
    `Once you have addressed ${them}, run \`keylight step deliver\` again, even if you delivered before.`,
  ].join(" ");
  const tells = words.map((text, index) => {
    const label = `tell ${index + 1} of ${words.length} · ${ref}`;
    return `--- ${label} ---\n${text}\n--- end of ${label} ---`;
  });
  return [intro, ...tells].join("\n\n");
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

/** The waiting batch this turn may take: every unclaimed tell targets it, and nothing before it is unsettled. */
function waitingFor(stored: StoredProgress, occurrence: string, turn: string): Tell[] | undefined {
  if (!unsettledAttempts(stored, occurrence).every((attempt) => carriedBy(attempt, turn))) return undefined;
  const waiting = unclaimedTells(stored, occurrence);
  return waiting.length && waiting.every((tell) => tell.target === turn) ? waiting : undefined;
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
    const waiting = waitingFor(stored, occurrence, point.turn);
    if (!waiting) return false;
    const ref = newAttemptRef(stored, waiting);
    const message = midTurnMessage(
      ref,
      waiting.map((tell) => tell.text),
    );
    const { unit, limit } = point.capacity;
    const size = unit === "utf8" ? Buffer.byteLength(message) : message.length;
    if (size > limit) return false;
    stored.tellAttempts ??= [];
    stored.tellAttempts.push({
      ref,
      step: name,
      occurrence,
      launch,
      session: point.session,
      tells: waiting.map((tell) => tell.id),
      at: now(),
      hook: point.hook,
      target: point.turn,
    });
    passed = { ref, message };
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
        candidate.occurrence === occurrence &&
        candidate.launch === launch &&
        candidate.session === session,
    );
    if (!attempt) throw new TaskError(`No tell attempt ${ref} was passed to this session of ${name}.`);
    if (attempt.acknowledgedAt) {
      said = `Tell attempt ${ref} is already acknowledged.`;
      return false;
    }
    const target = attempt.target!;
    const decision = attempt.turnEndDecision ?? attempt.decision;
    const pursued = !attempt.receipt && decision?.action !== "dismiss" && !decision?.resendRef;
    if (!pursued || openTurn(read(), { occurrence, launch, session }) !== target)
      throw new TaskError(
        `Tell attempt ${ref}'s turn has ended or the person has decided on it, so this cannot acknowledge it.`,
      );
    attempt.acknowledgedAt = now();
    attempt.turn = target;
    // The turn its watch lost is still the session's foreground turn.
    attempt.lostLaunch = undefined;
    const resend = awaitingResend(attempt);
    if (resend) resend.following = true;
    said = `Acknowledged tell attempt ${ref}. Follow its instructions now.`;
  });
  return said;
}
