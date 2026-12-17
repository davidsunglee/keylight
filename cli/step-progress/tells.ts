import { createHash } from "node:crypto";
import {
  awaitingResend,
  recipientTellState,
  type TellRecipient,
  unclaimedTells,
  unsettledAttempts,
} from "./tell-state";

/** The live session of the step a tell reaches, in the runner's pane. */
export interface LiveTellTarget {
  step: string;
  occurrence: string;
  pane: string;
  since: string;
  launch: string;
  session: string;
  directory?: string;
}

export interface TellReceipt {
  receipt: "queued" | "failed" | "uncertain";
  problem?: string;
}

/** Records what the harness made of a submission, unless the attempt already has an outcome, such as a dropped tell. */
export function noteReceipt(stored: TellHistory, ref: string, receipt: TellReceipt): false | undefined {
  const attempt = stored.tellAttempts?.find((candidate) => candidate.ref === ref);
  if (!attempt || attempt.receipt) return false;
  Object.assign(attempt, receipt);
}

export interface Tell {
  id: string;
  at: string;
  text: string;
  step: string;
  occurrence: string;
  /** The numbered review whose reviewer it is for; absent for the step's session. */
  reviewNumber?: number;
  /** The busy turn it was accepted during, as the harness names it. Only a hook in that turn passes it on. */
  target?: string;
}

export type TellDecision = "resend" | "dismiss";
export type TellOutcome = "uncertain" | "failed" | "following" | "ack-received" | "turn-end-uncertain" | "turn-ended";

export interface RecordedDecision {
  action: TellDecision;
  at: string;
  /** The last exited launch observed under the resend decision's lock, or null if there was none. */
  exitedLaunch?: string | null;
  resendRef?: string;
  following?: true;
}

export interface TellAttempt extends Partial<TellReceipt> {
  ref: string;
  /** When a hook claimed it, for a mid-turn tell, or when it was claimed for a reviewer's prompt. */
  at?: string;
  /** The hook that passed a mid-turn tell into its turn: after a tool batch, or at the turn's Stop. */
  hook?: "tool" | "stop";
  /** The busy turn a mid-turn tell was passed into, which its acknowledgement must still find open, unless a reviewer acknowledges it in a later turn once this one ended. */
  target?: string;
  acknowledgedAt?: string;
  step: string;
  occurrence: string;
  /** The numbered review whose reviewer it went to, in that reviewer's launch and conversation; absent for the step's session. */
  reviewNumber?: number;
  /** The round's request the reviewer was told to answer, with its findings file. */
  request?: string;
  launch: string;
  session: string;
  tells: string[];
  /** Identifies the complete message that carries it, for a resumed session or a reviewer's prompt, including everything around the tells. */
  resumeDigest?: string;
  /** Claude Code's prompt ID for the turn the attempt reached, which its hooks name the turn by. */
  prompt?: string;
  /** The turn the attempt reached: the one its prompt started, or the one its mid-turn tell was acknowledged in. */
  turn?: string;
  endedAt?: string;
  outcome?: string;
  lostLaunch?: true;
  decision?: RecordedDecision;
  turnEndDecision?: RecordedDecision;
  reported?: "turn-ended" | TellOutcome[];
}

export interface TellHistory {
  tells?: Tell[];
  tellAttempts?: TellAttempt[];
}

interface TellRecord extends TellHistory {
  steps: Record<string, { status: "open" | "done"; occurrence?: string }>;
  readonly supervisor?: { readonly tellDecisions?: Readonly<Record<string, string | readonly string[]>> };
}

export function openOccurrence(stored: TellRecord, name: string) {
  const step = stored.steps[name];
  return step?.status === "open" ? step.occurrence : undefined;
}

export interface TellObservation {
  event: string;
  outcome?: string;
  at: string;
  occurrence?: string;
  launch?: string;
  session?: string;
  ref?: string;
  turn?: string;
  promptId?: string;
}

export function isTellObservation(event: TellObservation) {
  return (
    (event.event === "prompt" && (event.ref || event.turn)) ||
    (event.event === "turn-end" && (event.turn || event.promptId)) ||
    event.event === "tell-drop" ||
    event.event === "tell-gap" ||
    event.event === "tell-start" ||
    event.event === "tell-end" ||
    event.event === "exit"
  );
}

function fromAttemptLaunch(attempt: TellAttempt, event: TellObservation) {
  const sessionMatches = event.session === attempt.session || (event.event === "exit" && !event.session);
  return event.occurrence === attempt.occurrence && event.launch === attempt.launch && sessionMatches;
}

function observedDrop(attempt: TellAttempt, event: TellObservation) {
  if (event.event === "tell-drop" && event.ref === attempt.ref && attempt.receipt !== "failed") return event.outcome;
}

function observedAttempt(attempt: TellAttempt, events: TellObservation[]) {
  let { turn, prompt, lostLaunch } = attempt;
  let drop: string | undefined;
  for (const event of events) {
    if (!fromAttemptLaunch(attempt, event)) continue;
    drop ??= observedDrop(attempt, event);
    if (leavesTurn(event, turn)) lostLaunch = true;
    if (event.ref === attempt.ref && event.turn) {
      turn ??= event.turn;
      prompt ??= event.promptId;
    }
    if (turn && (event.event === "turn-end" || event.event === "tell-end") && event.turn === turn)
      return { turn, prompt, endedAt: event.at, outcome: event.outcome };
  }
  if (turn !== attempt.turn || lostLaunch !== attempt.lostLaunch || drop !== undefined)
    return { turn, prompt, lostLaunch, drop };
}

function endsTurn(event: TellObservation, turn: string) {
  return (event.event === "turn-end" || event.event === "tell-end") && (event.turn === turn || event.promptId === turn);
}

/** The launch went, its watch lost the turn, or Codex started another turn without reporting this one's end. */
function leavesTurn(event: TellObservation, turn: string | undefined, since?: string) {
  if (event.event === "exit") return true;
  if (event.event === "tell-gap") return event.turn === turn;
  return event.event === "prompt" && !!event.turn && event.turn !== turn && !!since && event.at > since;
}

/** What the end of a mid-turn tell's turn settles: its outcome once acknowledged, else an uncertain receipt. */
function endedMidTurn(attempt: TellAttempt, event: TellObservation & { outcome?: string }): AttemptUpdate | undefined {
  if (attempt.acknowledgedAt) return { endedAt: event.at, outcome: event.outcome };
  if (attempt.receipt) return;
  const acknowledgement =
    attempt.reviewNumber === undefined
      ? `the session ran ${acknowledgeCommand(attempt.ref)}`
      : "the reviewer wrote its acknowledgement";
  return { missed: `its turn ended before ${acknowledgement}` };
}

/** An acknowledgement proves the session still had the turn a gap before it seemed to lose. */
function disprovedGap(attempt: TellAttempt, event: TellObservation) {
  return event.event === "tell-gap" && !!attempt.acknowledgedAt && event.at <= attempt.acknowledgedAt;
}

/** Whether a mid-turn attempt was acknowledged in a turn after the one it was passed into, which proves receipt only from then on. */
export const acknowledgedLater = (attempt: TellAttempt) =>
  !!attempt.hook && !!attempt.acknowledgedAt && !!attempt.turn && attempt.turn !== attempt.target;

/**
 * A mid-turn tell's turn as its hooks reported it: its end, or what lost it.
 * Before acknowledgement, an end leaves the batch's receipt uncertain.
 */
function observedMidTurnAttempt(attempt: TellAttempt, events: TellObservation[]): AttemptUpdate | undefined {
  const turn = attempt.turn ?? attempt.target!;
  // Turns between the passed one and a later acknowledgement's are not the attempt's to lose.
  const since = acknowledgedLater(attempt) ? attempt.acknowledgedAt : attempt.at;
  let lostLaunch = attempt.lostLaunch;
  for (const event of events) {
    if (!fromAttemptLaunch(attempt, event)) continue;
    const ended = endsTurn(event, turn) && endedMidTurn(attempt, event);
    if (ended) return ended;
    if (!disprovedGap(attempt, event) && leavesTurn(event, turn, since)) lostLaunch = true;
  }
  if (lostLaunch !== attempt.lostLaunch) return { lostLaunch };
}

interface AttemptUpdate {
  turn?: string;
  prompt?: string;
  endedAt?: string;
  outcome?: string;
  lostLaunch?: boolean;
  drop?: string;
  /** Why a mid-turn tell's receipt is uncertain. */
  missed?: string;
}

/** The command the session runs to acknowledge a mid-turn tell. */
export const acknowledgeCommand = (ref: string) => `keylight step ack ${ref}`;

function applyObservation(attempt: TellAttempt, update: AttemptUpdate | undefined) {
  if (!update || attempt.endedAt) return false;
  const resend = awaitingResend(attempt);
  if (resend && (update.endedAt || (update.turn && !attempt.turn))) resend.following = true;
  attempt.turn ??= update.turn;
  attempt.prompt ??= update.prompt;
  if (update.endedAt) attempt.endedAt = update.endedAt;
  if (update.outcome) attempt.outcome = update.outcome;
  if (update.lostLaunch) attempt.lostLaunch = true;
  if (update.drop !== undefined) {
    attempt.receipt = "failed";
    attempt.problem = update.drop;
  }
  if (update.missed) {
    attempt.receipt = "uncertain";
    attempt.problem = update.missed;
  }
  return true;
}

export function observeAttempt(attempt: TellAttempt | undefined, events: TellObservation[]) {
  if (!attempt || attempt.endedAt) return false;
  return applyObservation(
    attempt,
    attempt.hook ? observedMidTurnAttempt(attempt, events) : observedAttempt(attempt, events),
  );
}

export function checkResumeTurn(attempt: TellAttempt | undefined, events: TellObservation[]) {
  if (!attempt?.resumeDigest || attempt.turn || attempt.receipt !== "queued") return false;
  observeAttempt(attempt, events);
  if (!attempt.turn && attempt.receipt === "queued") {
    attempt.receipt = "uncertain";
    attempt.problem = "the resumed session did not identify the turn for its first message";
  }
  return true;
}

/** Folds the step log's events into the attempts for the step's session; a reviewer's are observed through its review's log. */
export function reconcileAttempts(attempts: TellAttempt[] | undefined, name: string, events: TellObservation[]) {
  let changed = false;
  for (const attempt of attempts ?? []) {
    if (attempt.step === name && attempt.reviewNumber === undefined && observeAttempt(attempt, events)) changed = true;
  }
  return changed;
}

const heading = "A note from the user for this step [tell ";

export function tellReference(message: string) {
  if (message.startsWith(heading)) return /^([0-9a-f]+)\]:\n/.exec(message.slice(heading.length))?.[1];
}

export function tellMessage(ref: string, words: string[]) {
  return `${heading}${ref}]:\n${words.join("\n\n")}`;
}

function needsDecision(attempt: TellAttempt) {
  if (attempt.endedAt) return false;
  return attempt.lostLaunch || (!attempt.turn && (attempt.receipt === "uncertain" || attempt.receipt === "failed"));
}

/** Whether the attempt waits on the person's resend or dismiss decision, which they have yet to make. */
export function awaitsDecision(attempt: TellAttempt) {
  return needsDecision(attempt) && !(attempt.turnEndDecision ?? attempt.decision);
}

function attemptState(attempt: TellAttempt) {
  if (attempt.endedAt) return "turn ended";
  if (attempt.hook && !attempt.lostLaunch && !attempt.receipt)
    return attempt.acknowledgedAt ? "ack received" : "ack requested";
  if (attempt.turn) return attempt.lostLaunch ? "turn end uncertain" : "turn started";
  if (attempt.receipt === "failed") return "failed";
  return attempt.lostLaunch ? "uncertain" : (attempt.receipt ?? "uncertain");
}

function missingTurnEnd(attempt: TellAttempt) {
  return !!(attempt.turn && attempt.lostLaunch && (!attempt.decision || attempt.decision.following));
}

function pendingDecisionRef(attempt: TellAttempt, occurrence: string | undefined) {
  if (attempt.occurrence !== occurrence || !needsDecision(attempt) || attempt.turnEndDecision) return;
  if (missingTurnEnd(attempt)) return `${attempt.ref}/2`;
  if (!attempt.decision) return attempt.ref;
}

export function decideAttempt(
  attempt: TellAttempt,
  ref: string,
  action: TellDecision,
  at: string,
  events: TellObservation[],
) {
  const before = attempt.turn;
  observeAttempt(attempt, events);
  if (!before && attempt.turn && !attempt.endedAt && !attempt.decision)
    return { problem: `Tell attempt ${ref} has since started turn ${attempt.turn}. Check its status.` };
  const key = ref === attempt.ref ? "decision" : "turnEndDecision";
  const recorded = attempt[key];
  if (recorded && recorded.action !== action)
    return {
      problem: `Tell attempt ${ref} already has a ${recorded.action} decision (${attemptState(attempt)}).`,
    };
  const pending = pendingDecisionRef(attempt, attempt.occurrence);
  if (!recorded && ref !== pending) {
    const message = pending ? `The outstanding decision is ${pending}.` : "It has no outstanding decision.";
    return { problem: `Tell attempt ${ref} is ${attemptState(attempt)}. ${message}` };
  }
  if (!recorded) {
    const decision: RecordedDecision = { action, at };
    if (action === "resend") {
      const exit = events.findLast((event) => event.occurrence === attempt.occurrence && event.event === "exit");
      decision.exitedLaunch = exit?.launch ?? null;
    }
    attempt[key] = decision;
  }
  return {
    message: action === "resend" ? `Authorized resending tell attempt ${ref}.` : `Dismissed tell attempt ${ref}.`,
  };
}

export function nextTellReport(stored: TellRecord) {
  for (const attempt of stored.tellAttempts ?? []) {
    const report = tellReport(stored, attempt);
    if (report)
      return { ...attempt, ...(report.outcome === "turn-ended" && { turnOutcome: attempt.outcome }), ...report };
  }
}

export function tellReport(stored: TellRecord, attempt: TellAttempt) {
  const outcome = reportableOutcome(attempt);
  if (!outcome) return;
  const decisionRef = pendingDecisionRef(attempt, openOccurrence(stored, attempt.step));
  const told = decisionRef ? toldDecisions(stored, attempt.step).includes(toldDecision(attempt, outcome)) : false;
  if (decisionRef ? told : attempt.reported?.includes(outcome)) return;
  return { outcome, decisionRef };
}

/** How the supervisor's record of the decisions it was asked for names this one. */
function toldDecision(attempt: TellAttempt, outcome: TellOutcome) {
  return `${attempt.ref}:${outcome}`;
}

function toldDecisions(stored: TellRecord, step: string): readonly string[] {
  const told = stored.supervisor?.tellDecisions?.[step];
  return typeof told === "string" ? [told] : (told ?? []);
}

/**
 * The step's decisions the supervisor has been asked for once it hears this
 * one, keeping only those still outstanding, so each is asked once and the
 * record does not grow.
 */
export function toldDecisionsWith(stored: TellRecord, attempt: TellAttempt, outcome: TellOutcome) {
  const occurrence = openOccurrence(stored, attempt.step);
  const outstanding = new Set(
    (stored.tellAttempts ?? []).flatMap((candidate) => {
      const pending = candidate.step === attempt.step && pendingDecisionRef(candidate, occurrence);
      const asked = pending && reportableOutcome(candidate);
      return asked ? [toldDecision(candidate, asked)] : [];
    }),
  );
  const told = toldDecisions(stored, attempt.step).filter((key) => outstanding.has(key));
  const key = toldDecision(attempt, outcome);
  return told.includes(key) ? told : [...told, key];
}

export function acknowledgeTellReport(attempt: TellAttempt, outcome: TellOutcome) {
  const reported = Array.isArray(attempt.reported) ? attempt.reported : [];
  if (!reported.includes(outcome)) attempt.reported = [...reported, outcome];
}

function reportableOutcome(attempt: TellAttempt): TellOutcome | undefined {
  // Receipt is news of its own, ahead of the turn's outcome, unless the person must decide on the attempt first.
  const heard = Array.isArray(attempt.reported) && attempt.reported.includes("ack-received");
  if (attempt.acknowledgedAt && !heard && !needsDecision(attempt)) return "ack-received";
  if (attempt.endedAt) return "turn-ended";
  if (attempt.turnEndDecision) return;
  if (missingTurnEnd(attempt)) return "turn-end-uncertain";
  if (attempt.decision?.following) return "following";
  if (attempt.decision || !needsDecision(attempt)) return;
  return attempt.receipt === "failed" && !attempt.turn ? "failed" : "uncertain";
}

function attemptFacts(attempt: TellAttempt, occurrence: string | undefined) {
  const { ref, session, turn, endedAt, problem, decision, receipt, hook, acknowledgedAt } = attempt;
  const turnEndDecision = attempt.turnEndDecision && { ref: `${ref}/2`, ...attempt.turnEndDecision };
  return {
    ref,
    session,
    ...(hook && { hook, target: attempt.target, claimedAt: attempt.at }),
    ...(acknowledgedAt && { acknowledgedAt }),
    turn,
    endedAt,
    outcome: attempt.outcome,
    problem,
    decision,
    receipt,
    state: attemptState(attempt),
    decisionRef: pendingDecisionRef(attempt, occurrence),
    turnEndDecision,
  };
}

export function tellStatus(stored: TellRecord, name: string) {
  const occurrence = openOccurrence(stored, name);
  const byTell = new Map<string, TellAttempt[]>();
  for (const attempt of stored.tellAttempts ?? []) {
    if (attempt.step !== name) continue;
    for (const id of attempt.tells) {
      const attempts = byTell.get(id);
      if (attempts) attempts.push(attempt);
      else byTell.set(id, [attempt]);
    }
  }
  return (stored.tells ?? [])
    .filter((tell) => tell.step === name)
    .map((tell) => {
      const attempts = byTell.get(tell.id)?.map((attempt) => attemptFacts(attempt, occurrence));
      return { ...tell, state: "waiting", ...attempts?.at(-1), ...(attempts && attempts.length > 1 && { attempts }) };
    });
}

/**
 * Why the tells for the occurrence's session forbid a delivery now, without
 * their words: some have yet to reach the session, one passed to it is
 * unacknowledged, or one awaits the person's decision. A reviewer's tells
 * hold the step open without refusing the session's delivery.
 */
export function deliveryObstacle(
  stored: TellHistory,
  step: string,
  occurrence: string | undefined,
): string | undefined {
  if (!occurrence) return;
  const session = { step, occurrence };
  const unsettled = unsettledAttempts(stored, session);
  const undecided = unsettled.find(awaitsDecision);
  if (undecided)
    return `the person has yet to decide in the supervisor what to do with tell attempt ${undecided.ref}. Wait for their decision, then deliver again.`;
  const unacknowledged = unsettled.find(
    (attempt) => attempt.hook && !attempt.acknowledgedAt && !attempt.receipt && !attempt.lostLaunch,
  );
  if (unacknowledged)
    return `tell attempt ${unacknowledged.ref} reached this session and is not acknowledged. Follow the instructions in its context, then deliver again.`;
  const waiting =
    unclaimedTells(stored, session).length + unsettled.filter((attempt) => awaitingResend(attempt)).length;
  if (waiting)
    return "the person sent instructions that have not reached this session yet. They arrive after a tool call or as this turn finishes. Address them, then deliver again.";
}

function attemptTells(stored: TellHistory, attempt: TellAttempt) {
  const ids = new Set(attempt.tells);
  return (stored.tells ?? []).filter((tell) => ids.has(tell.id));
}

export function attemptWords(stored: TellHistory, attempt: TellAttempt) {
  return attemptTells(stored, attempt).map((tell) => tell.text);
}

/** A reference no attempt has, and that none of the words contain, so it cannot be mistaken for their text. */
export function newAttemptRef(stored: TellHistory, tells: Tell[]) {
  let ref: string;
  do {
    ref = crypto.randomUUID().slice(0, 8);
  } while (stored.tellAttempts?.some((a) => a.ref === ref) || tells.some((tell) => tell.text.includes(ref)));
  return ref;
}

/** Identifies a whole message that carries an attempt, which the recipient's hook later matches its turn by. */
export function submissionDigest(message: string) {
  return createHash("sha256").update(message).digest("hex");
}

/**
 * The tells the recipient's next attempt carries, with a fresh reference:
 * those of the earliest authorized resend, else every unclaimed one. Nothing
 * while an attempt is active or nothing waits. Marks the resend as replaced.
 */
export function takeWaitingTells(stored: TellHistory, recipient: TellRecipient) {
  const progress = recipientTellState(stored, recipient);
  if (!progress.queuedTell || progress.activeAttempt) return;
  const resent = unsettledAttempts(stored, recipient).find(awaitingResend);
  const authorization = resent && awaitingResend(resent);
  const waiting = resent ? attemptTells(stored, resent) : unclaimedTells(stored, recipient);
  const ref = newAttemptRef(stored, waiting);
  if (authorization) authorization.resendRef = ref;
  return { ref, waiting };
}

/**
 * Claims the session's waiting tells as one submission attempt. A resumed
 * session's first message is the marked tells followed by `resume.after`,
 * and its digest is how the session's hook later matches the turn.
 */
export function claimWaitingTells(stored: TellHistory, target: LiveTellTarget, resume?: { after: string }) {
  const { step, occurrence, launch, session } = target;
  const taken = takeWaitingTells(stored, { step, occurrence });
  if (!taken) return;
  const { ref, waiting } = taken;
  const marked = tellMessage(
    ref,
    waiting.map((tell) => tell.text),
  );
  const message = resume ? [marked, resume.after].join("\n\n") : marked;
  stored.tellAttempts ??= [];
  stored.tellAttempts.push({
    ref,
    step,
    occurrence,
    launch,
    session,
    tells: waiting.map((tell) => tell.id),
    ...(resume && { resumeDigest: submissionDigest(message) }),
  });
  return { ref, marked, message };
}
