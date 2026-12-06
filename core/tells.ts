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
  reported?: "turn-ended";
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

function observedAttempt(attempt: TellAttempt, events: TellObservation[]) {
  let turn = attempt.turn;
  for (const event of events) {
    if (event.occurrence !== attempt.occurrence || event.launch !== attempt.launch || event.session !== attempt.session)
      continue;
    if (event.event === "prompt" && event.ref === attempt.ref) turn ??= event.turn;
    if (turn && event.event === "turn-end" && event.turn === turn) return { turn, endedAt: event.at };
  }
  if (turn !== attempt.turn) return { turn };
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
    if (!attempt.endedAt && updates.has(attempt.ref)) Object.assign(attempt, updates.get(attempt.ref));
  }
}

const heading = "A note from the user for this step [tell ";

export function tellReference(message: string) {
  if (message.startsWith(heading)) return /^([0-9a-f]+)\]:\n/.exec(message.slice(heading.length))?.[1];
}

export function tellMessage(ref: string, words: string[]) {
  return `${heading}${ref}]:\n${words.join("\n\n")}`;
}

function tellView(stored: TellHistory, name: string, occurrence?: string) {
  const attempts = new Map<string, TellAttempt>();
  for (const attempt of stored.tellAttempts ?? []) {
    if (attempt.step === name && (!occurrence || attempt.occurrence === occurrence))
      for (const id of attempt.tells) attempts.set(id, attempt);
  }
  return (stored.tells ?? [])
    .filter((tell) => tell.step === name && (!occurrence || tell.occurrence === occurrence))
    .map((tell) => ({ tell, attempt: attempts.get(tell.id) }));
}

export function tellStatus(stored: TellHistory, name: string) {
  return tellView(stored, name).map(({ tell, attempt }) => ({
    ...tell,
    state: attempt?.endedAt
      ? "turn ended"
      : attempt?.turn
        ? "turn started"
        : (attempt?.receipt ?? (attempt ? "uncertain" : "waiting")),
    ...(attempt && {
      ref: attempt.ref,
      session: attempt.session,
      turn: attempt.turn,
      endedAt: attempt.endedAt,
      problem: attempt.problem,
    }),
  }));
}

export function tellProgress(stored: TellHistory, occurrence: string) {
  const last = stored.tells?.findLast((tell) => tell.occurrence === occurrence);
  if (!last) return {};
  // Every claim takes the waiting suffix. An opening can have only one unfinished attempt.
  const attempt = stored.tellAttempts?.findLast((attempt) => attempt.occurrence === occurrence);
  const queued = attempt?.tells.at(-1) !== last.id;
  return {
    lastTell: last.id,
    ...(queued && { queuedTell: true as const }),
    ...(attempt && !attempt.endedAt && { activeAttempt: attempt.ref }),
    ...((queued || !attempt?.endedAt) && { pendingTells: true as const }),
  };
}

export function claimWaitingTells(stored: TellHistory, target: TellTarget) {
  const history = tellView(stored, target.step, target.occurrence);
  if (history.some(({ attempt }) => attempt && !attempt.endedAt)) return;
  const waiting = history.filter(({ attempt }) => !attempt).map(({ tell }) => tell);
  if (!waiting.length) return;
  stored.tellAttempts ??= [];
  const attempts = stored.tellAttempts;
  let ref: string;
  do {
    ref = crypto.randomUUID().slice(0, 8);
  } while (attempts.some((a) => a.ref === ref));
  const { step, occurrence, launch, session } = target;
  attempts.push({ ref, step, occurrence, launch, session, tells: waiting.map((tell) => tell.id) });
  return {
    ref,
    message: tellMessage(
      ref,
      waiting.map((tell) => tell.text),
    ),
  };
}
