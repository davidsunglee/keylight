export interface TellTarget {
  step: string;
  occurrence: string;
  pane: string;
  since: string;
  launch: string;
  session: string;
}

export interface Tell {
  id: string;
  at: string;
  text: string;
  step: string;
  occurrence: string;
}

export type TellDecision = "resend" | "dismiss";
export type TellOutcome = "uncertain" | "failed" | "following" | "turn-end-uncertain" | "turn-ended";

interface RecordedDecision {
  action: TellDecision;
  at: string;
  resendRef?: string;
  following?: true;
}

export interface TellAttempt {
  ref: string;
  step: string;
  occurrence: string;
  launch: string;
  session: string;
  tells: string[];
  receipt?: "queued" | "failed" | "uncertain";
  problem?: string;
  turn?: string;
  endedAt?: string;
  lostLaunch?: true;
  decision?: RecordedDecision;
  turnEndDecision?: RecordedDecision;
  reported?: "turn-ended" | TellOutcome[];
}

export interface TellHistory {
  tells?: Tell[];
  tellAttempts?: TellAttempt[];
}

export interface TellObservation {
  event: string;
  at: string;
  occurrence?: string;
  launch?: string;
  session?: string;
  ref?: string;
  turn?: string;
}

function fromAttemptLaunch(attempt: TellAttempt, event: TellObservation) {
  const sessionMatches = event.session === attempt.session || (event.event === "exit" && !event.session);
  return event.occurrence === attempt.occurrence && event.launch === attempt.launch && sessionMatches;
}

function observedAttempt(attempt: TellAttempt, events: TellObservation[]) {
  let turn = attempt.turn;
  let lostLaunch = attempt.lostLaunch;
  for (const event of events) {
    if (!fromAttemptLaunch(attempt, event)) continue;
    if (event.event === "exit") lostLaunch = true;
    if (event.event === "prompt" && event.ref === attempt.ref) turn ??= event.turn;
    if (turn && event.event === "turn-end" && event.turn === turn) return { turn, endedAt: event.at };
  }
  if (turn !== attempt.turn || lostLaunch !== attempt.lostLaunch) return { turn, lostLaunch };
}

export function observedAttempts(attempts: TellAttempt[] | undefined, name: string, events: TellObservation[]) {
  const updates = new Map<string, NonNullable<ReturnType<typeof observedAttempt>>>();
  for (const attempt of attempts ?? []) {
    if (attempt.step !== name || attempt.endedAt) continue;
    const observed = observedAttempt(attempt, events);
    if (observed) updates.set(attempt.ref, observed);
  }
  return updates;
}

export function applyObservations(attempts: TellAttempt[] | undefined, updates: ReturnType<typeof observedAttempts>) {
  for (const attempt of attempts ?? []) {
    const update = updates.get(attempt.ref);
    if (!update || attempt.endedAt) continue;
    const resend = awaitingResend(attempt);
    if (resend && (update.endedAt || (update.turn && !attempt.turn))) resend.following = true;
    attempt.turn ??= update.turn;
    if (update.endedAt) attempt.endedAt = update.endedAt;
    if (update.lostLaunch) attempt.lostLaunch = true;
  }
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

function attemptState(attempt: TellAttempt) {
  if (attempt.endedAt) return "turn ended";
  if (attempt.turn) return attempt.lostLaunch ? "turn end uncertain" : "turn started";
  if (attempt.receipt === "failed") return "failed";
  return attempt.lostLaunch ? "uncertain" : (attempt.receipt ?? "uncertain");
}

function qualifiedDecision(attempt: TellAttempt) {
  return !!(attempt.decision?.following && attempt.turn && attempt.lostLaunch);
}

export function pendingDecisionRef(attempt: TellAttempt) {
  if (!needsDecision(attempt) || attempt.turnEndDecision) return;
  if (qualifiedDecision(attempt)) return `${attempt.ref}/2`;
  if (!attempt.decision) return attempt.ref;
}

export function decideAttempt(attempt: TellAttempt, ref: string, action: TellDecision, at: string) {
  const key = ref === attempt.ref ? "decision" : "turnEndDecision";
  const recorded = attempt[key];
  if (recorded && recorded.action !== action)
    return {
      problem: `Tell attempt ${ref} already has a ${recorded.action} decision (${attemptState(attempt)}).`,
    };
  if (!recorded && ref !== pendingDecisionRef(attempt))
    return { problem: `Tell attempt ${ref} is ${attemptState(attempt)} and has no outstanding decision.` };
  attempt[key] ??= { action, at };
  return {
    message: action === "resend" ? `Authorized resending tell attempt ${ref}.` : `Dismissed tell attempt ${ref}.`,
  };
}

export function nextTellOutcome(attempt: TellAttempt): TellOutcome | undefined {
  const outcome = reportableOutcome(attempt);
  if (outcome && !attempt.reported?.includes(outcome)) return outcome;
}

function reportableOutcome(attempt: TellAttempt): TellOutcome | undefined {
  if (attempt.endedAt) return "turn-ended";
  if (attempt.turnEndDecision) return;
  if (qualifiedDecision(attempt)) return "turn-end-uncertain";
  if (attempt.decision?.following) return "following";
  if (attempt.decision || !needsDecision(attempt)) return;
  return attempt.receipt === "failed" && !attempt.turn ? "failed" : "uncertain";
}

function attemptFacts(attempt: TellAttempt) {
  const { ref, session, turn, endedAt, problem, decision, receipt } = attempt;
  const turnEndDecision = attempt.turnEndDecision && { ref: `${ref}/2`, ...attempt.turnEndDecision };
  return {
    ref,
    session,
    turn,
    endedAt,
    problem,
    decision,
    receipt,
    state: attemptState(attempt),
    decisionRef: pendingDecisionRef(attempt),
    turnEndDecision,
  };
}

export function tellStatus(stored: TellHistory, name: string) {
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
      const attempts = byTell.get(tell.id)?.map(attemptFacts);
      return { ...tell, state: "waiting", ...attempts?.at(-1), ...(attempts && attempts.length > 1 && { attempts }) };
    });
}

function awaitingResend(attempt: TellAttempt) {
  const decision = attempt.turnEndDecision ?? attempt.decision;
  if (decision?.action === "resend" && !decision.following && !decision.resendRef && !attempt.endedAt) return decision;
}

export function tellProgress(
  stored: TellHistory,
  occurrence: string,
): { lastTell?: string; activeAttempt?: string; queuedTell?: true; pendingTells?: true } {
  const last = stored.tells?.findLast((tell) => tell.occurrence === occurrence);
  if (!last) return {};
  // A resend claims the same group before any waiting suffix can be submitted.
  const attempt = stored.tellAttempts?.findLast((attempt) => attempt.occurrence === occurrence);
  const resend = attempt && awaitingResend(attempt);
  const queued = resend || attempt?.tells.at(-1) !== last.id;
  const active =
    attempt && !resend && !attempt.endedAt && (attempt.turnEndDecision ?? attempt.decision)?.action !== "dismiss";
  return {
    lastTell: last.id,
    ...(queued && { queuedTell: true as const }),
    ...(active && { activeAttempt: attempt.ref }),
    ...((queued || active) && { pendingTells: true as const }),
  };
}

export function claimWaitingTells(stored: TellHistory, target: TellTarget) {
  const { step, occurrence, launch, session } = target;
  const progress = tellProgress(stored, occurrence);
  if (!progress.queuedTell || progress.activeAttempt) return;
  const previous = stored.tellAttempts?.findLast((attempt) => attempt.occurrence === occurrence);
  const tells = stored.tells!.filter((tell) => tell.occurrence === occurrence);
  const authorization = previous && awaitingResend(previous);
  const ids = new Set(previous?.tells);
  const waiting = authorization
    ? tells.filter((tell) => ids.has(tell.id))
    : tells.slice(previous ? tells.findIndex((tell) => tell.id === previous.tells.at(-1)) + 1 : 0);
  stored.tellAttempts ??= [];
  const attempts = stored.tellAttempts;
  let ref: string;
  do {
    ref = crypto.randomUUID().slice(0, 8);
  } while (attempts.some((a) => a.ref === ref));
  if (authorization) authorization.resendRef = ref;
  attempts.push({ ref, step, occurrence, launch, session, tells: waiting.map((tell) => tell.id) });
  return {
    ref,
    message: tellMessage(
      ref,
      waiting.map((tell) => tell.text),
    ),
  };
}
