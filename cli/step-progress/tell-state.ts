// Where an occurrence's tells stand, from one read of the tell history: for
// each recipient, the step's session or a numbered reviewer, what waits to
// reach it and what reached it; and across the occurrence, whether any tell
// is still outstanding, which keeps the step from completing.

import type { RecordedDecision, Tell, TellAttempt, TellHistory } from "./tells";

/** Who a tell is for: the step's session, or with `reviewNumber` the native reviewer of that numbered review. */
export interface TellRecipient {
  step: string;
  occurrence: string;
  reviewNumber?: number;
}

/** Whether a tell or attempt is for `recipient`. One recorded with no review number is for the step's session. */
const isFor = (entry: TellRecipient, recipient: TellRecipient) =>
  entry.step === recipient.step &&
  entry.occurrence === recipient.occurrence &&
  entry.reviewNumber === recipient.reviewNumber;

export function awaitingResend(attempt: TellAttempt) {
  const decision = attempt.turnEndDecision ?? attempt.decision;
  if (decision?.action === "resend" && !decision.following && !decision.resendRef && !attempt.endedAt) return decision;
}

/** An attempt nothing more is awaited from: its turn ended, the person dismissed it, or a resend replaced it. */
function settled(attempt: TellAttempt) {
  const decision = attempt.turnEndDecision ?? attempt.decision;
  return !!attempt.endedAt || decision?.action === "dismiss" || (!!decision?.resendRef && !decision.following);
}

/** Every attempt for the recipient, in claim order. */
export function recipientAttempts(stored: TellHistory, recipient: TellRecipient) {
  return (stored.tellAttempts ?? []).filter((attempt) => isFor(attempt, recipient));
}

/** The recipient's attempts still awaiting something: an observation, a decision or a resend. */
export function unsettledAttempts(stored: TellHistory, recipient: TellRecipient) {
  return recipientAttempts(stored, recipient).filter((attempt) => !settled(attempt));
}

/** The recipient's tells after the last of them any attempt claimed, in acceptance order. */
export function unclaimedTells(stored: TellHistory, recipient: TellRecipient): Tell[] {
  const tells = (stored.tells ?? []).filter((tell) => isFor(tell, recipient));
  const claimed = new Set(
    (stored.tellAttempts ?? []).flatMap((attempt) => (isFor(attempt, recipient) ? attempt.tells : [])),
  );
  let from = 0;
  for (const [index, tell] of tells.entries()) if (claimed.has(tell.id)) from = index + 1;
  return tells.slice(from);
}

/** What waits to reach one recipient and what reached it. */
export interface RecipientTellState {
  /** Tells, or an authorized resend, wait to be claimed. */
  queuedTell?: true;
  /** The latest attempt still awaiting an observation. */
  activeAttempt?: string;
  /** The earliest authorized resend, which goes ahead of every tell accepted after it. */
  resend?: RecordedDecision;
  /** The turn the active attempt reached, or was passed into, while its launch has not lost it. */
  observedTurn?: { turn: string; launch: string };
  /** Turns a mid-turn tell was acknowledged in. */
  steeredTurns?: { turn: string; launch: string }[];
  /** Anything is queued for the recipient or awaited from an attempt. */
  outstanding?: true;
}

export function recipientTellState(stored: TellHistory, recipient: TellRecipient): RecipientTellState {
  const attempts = recipientAttempts(stored, recipient);
  const unsettled = attempts.filter((attempt) => !settled(attempt));
  const steeredTurns = attempts.flatMap(({ hook, acknowledgedAt, turn, launch }) =>
    hook && acknowledgedAt && turn ? [{ turn, launch }] : [],
  );
  const resend = unsettled.map(awaitingResend).find((decision) => decision !== undefined);
  const active = unsettled.filter((attempt) => !awaitingResend(attempt));
  const queued = !!resend || unclaimedTells(stored, recipient).length > 0;
  const watched = active.at(-1);
  const turn = watched && !watched.lostLaunch ? (watched.turn ?? watched.target) : undefined;
  return {
    ...(resend && { resend }),
    ...(queued && { queuedTell: true as const }),
    ...(watched && { activeAttempt: watched.ref }),
    ...(watched && turn && { observedTurn: { turn, launch: watched.launch } }),
    ...(steeredTurns.length && { steeredTurns }),
    ...((queued || active.length > 0) && { outstanding: true as const }),
  };
}

/** Whether anything keeps the occurrence's tells outstanding, and the latest one accepted, whoever it is for. */
export interface StepTellSummary {
  pendingTells?: true;
  lastTell?: string;
}

/** The occurrence's recipients: its session, and each numbered review a tell was accepted for. */
function tellRecipients(stored: TellHistory, step: string, occurrence: string): TellRecipient[] {
  const reviews = new Set<number>();
  for (const tell of stored.tells ?? [])
    if (tell.step === step && tell.occurrence === occurrence && tell.reviewNumber !== undefined)
      reviews.add(tell.reviewNumber);
  return [{ step, occurrence }, ...[...reviews].map((reviewNumber) => ({ step, occurrence, reviewNumber }))];
}

/**
 * The occurrence's summary across its recipients. A reviewer whose review is
 * no longer open, as `reviewOpen` says, holds nothing outstanding: no prompt
 * can reach it any more.
 */
export function stepTellSummary(
  stored: TellHistory,
  step: string,
  occurrence: string,
  reviewOpen: (reviewNumber: number) => boolean,
): StepTellSummary {
  const last = stored.tells?.findLast((tell) => tell.step === step && tell.occurrence === occurrence);
  if (!last) return {};
  const pending = tellRecipients(stored, step, occurrence).some(
    (recipient) =>
      (recipient.reviewNumber === undefined || reviewOpen(recipient.reviewNumber)) &&
      recipientTellState(stored, recipient).outstanding,
  );
  return { lastTell: last.id, ...(pending && { pendingTells: true as const }) };
}
