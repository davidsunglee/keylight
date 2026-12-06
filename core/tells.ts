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
