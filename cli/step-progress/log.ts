// A step's event log: <task folder>/.keylight-events/<step>.jsonl, one short
// JSON line per thing a supervised session's hooks, its delivery or its runner
// observed. Each numbered review's native reviewer has its own beside it, at
// reviews/<NN>-<boundary>.jsonl. Only the step progress module reads them; a
// hook asks it which turn is active or was interrupted. A line holds no
// prompt text or tool input.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Review, ReviewerObservation } from "../../plugin/skills/review-loop/scripts/contracts";
import { withRecordLock } from "../record-lock";

/** The background work a turn end lists: how much, and the sub-agents among it by id. */
export interface StillRunning {
  background: number;
  agents?: string[];
}

/** What a hook reports, in keylight's terms: the harness's payload read once, where it arrives. */
export type HookObservation =
  | { event: "tell-prompt"; session: string; ref: string; promptId: string }
  | { event: "tell-drop"; session: string; ref: string; outcome: string }
  | { event: "tell-gap"; session: string; turn: string }
  | { event: "tell-start"; session: string; ref: string; turn: string; promptId?: string }
  | { event: "tell-end"; session: string; turn: string; outcome: string; promptId?: string }
  /** A Stop continued the turn to pass it a mid-turn tell, so the turn has not ended. */
  | { event: "tell-continue"; session: string; turn: string; ref: string }
  /** A prompt reached the session: one the person typed, or one the harness wrote, such as a sub-agent's return. */
  | { event: "prompt"; session?: string; by: "person" | "harness"; promptId?: string; turn?: string; ref?: string }
  /** The session's turn ended, with this much background work still running, `agents` naming its sub-agents. */
  | ({ event: "turn-end"; session?: string; turn?: string; promptId?: string } & StillRunning)
  /** A permission request appeared, or a tool call finished: `request` names the call, `agent` its sub-agent. */
  | {
      event: "permission" | "tool-end";
      session?: string;
      agent?: string;
      request: string;
      turn?: string;
      promptId?: string;
    }
  /** The harness confirmed a human permission prompt. The id distinguishes repeated prompts. */
  | { event: "permission-prompt"; session?: string; id: string };

export type Observation = { occurrence?: string; launch?: string } & (
  | {
      event: "launch";
      session?: string;
      pane?: string;
      directory?: string;
      /** The runner starts the session with a message. */
      prompted: boolean;
      resumed?: true;
    }
  | HookObservation
  /** The session ran `keylight step deliver` with its evidence present. */
  | { event: "delivery"; session?: string }
  /** The session's harness exited. */
  | { event: "exit"; session?: string; code: number }
);

export type StepEvent = Observation & { at: string };

const EVENTS_DIR = ".keylight-events";

const logFile = (folder: string, step: string) => join(folder, EVENTS_DIR, `${step}.jsonl`);

function recordedOutcome(folder: string, step: string, outcome: Observation) {
  if (outcome.event !== "tell-end" && outcome.event !== "tell-drop") return false;
  return readEvents(folder, step).some((e) => {
    if (e.occurrence !== outcome.occurrence || e.launch !== outcome.launch || e.session !== outcome.session)
      return false;
    if (e.event === "tell-end" && outcome.event === e.event) return outcome.turn === e.turn;
    return e.event === "tell-drop" && outcome.event === e.event && outcome.ref === e.ref;
  });
}

/**
 * Appends what a hook, the runner or a delivery observed. Takes the record
 * lock, which is not re-entrant, so no lent change calls it: a prompt and
 * automatic completion must agree on which arrived first.
 */
export function logObservation(folder: string, step: string, observation: Observation) {
  withRecordLock(folder, () => appendObservation(folder, step, observation));
}

/** Appends an observation for a lent change, which already holds the record lock. */
export function appendObservation(folder: string, step: string, observation: Observation) {
  if (recordedOutcome(folder, step, observation)) return;
  mkdirSync(dirname(logFile(folder, step)), { recursive: true });
  appendFileSync(logFile(folder, step), `${JSON.stringify({ at: new Date().toISOString(), ...observation })}\n`);
}

function parseLine(line: string): StepEvent | null {
  try {
    const event = JSON.parse(line) as StepEvent | null;
    return typeof event?.event === "string" && typeof event.at === "string" ? event : null;
  } catch {
    return null;
  }
}

/** The step's events, oldest first. A line cut short or otherwise unreadable is skipped. */
function readEvents(folder: string, step: string): StepEvent[] {
  const file = logFile(folder, step);
  if (!existsSync(file)) return [];
  const events = readFileSync(file, "utf8")
    .split("\n")
    .map(parseLine)
    .filter((event) => event !== null);
  // Claude's classic prompt precedes the transcript row that identifies its author.
  const prompts = new Map<string, Extract<StepEvent, { event: "prompt" }>>();
  for (const e of events) {
    if (e.event === "prompt" && e.promptId) prompts.set(e.promptId, e);
    if ((e.event !== "tell-prompt" && e.event !== "tell-start") || !e.promptId) continue;
    const prompt = prompts.get(e.promptId);
    if (prompt && prompt.occurrence === e.occurrence && prompt.launch === e.launch && prompt.session === e.session)
      prompt.by = "harness";
  }
  return events;
}

/** The step's events and the log's size in bytes when they were read, which says whether the log has grown since. */
export interface LogRead {
  events: StepEvent[];
  size: number;
}

/**
 * The step's events as `readEvents` gives them, read again only when the log's
 * size has changed: a long step logs thousands of lines, and most passes find
 * nothing new.
 */
export function logReader(folder: string, step: string): () => LogRead {
  let read: LogRead = { events: [], size: -1 };
  return () => {
    const size = existsSync(logFile(folder, step)) ? statSync(logFile(folder, step)).size : 0;
    if (size !== read.size) read = { events: readEvents(folder, step), size };
    return read;
  };
}

export function eventReader(folder: string, step: string): () => StepEvent[] {
  const read = logReader(folder, step);
  return () => read().events;
}

/** One session of one launch of an occurrence, as a hook names it from its environment and payload. */
interface LaunchedSession {
  occurrence?: string;
  launch?: string;
  session?: string;
}

const fromSession = (event: StepEvent, { occurrence, launch, session }: LaunchedSession) =>
  event.occurrence === occurrence && event.launch === launch && event.session === session;

/**
 * Whether the session's turn is active, for the tell-readiness hook: true
 * after its last prompt, false after its last turn end, and undefined when
 * the log holds neither. Read without the lock.
 */
export function hasActiveTurn(folder: string, step: string, launched: LaunchedSession): boolean | undefined {
  const last = readEvents(folder, step).findLast(
    (event) => fromSession(event, launched) && (event.event === "prompt" || event.event === "turn-end"),
  );
  return last && last.event === "prompt";
}

/** A turn as its harness names it in hooks: Codex by its turn ID, Claude Code by its prompt ID. */
export function turnKey(event: StepEvent): string | undefined {
  if (event.event === "tell-end") return event.promptId ?? event.turn;
  if (event.event !== "prompt" && event.event !== "turn-end" && event.event !== "tool-end") return undefined;
  return event.turn ?? event.promptId;
}

/**
 * The turn the session's last prompt opened, until a turn end or the launch's
 * exit closes it. Undefined when no logged prompt names it, as when Codex
 * missed the opening prompt while its hooks awaited trust.
 */
export function openTurn(events: StepEvent[], launched: LaunchedSession): string | undefined {
  let open: string | undefined;
  for (const event of events) {
    if (event.occurrence !== launched.occurrence || event.launch !== launched.launch) continue;
    if (event.event === "exit") open = undefined;
    if (event.session !== launched.session) continue;
    if (event.event === "prompt") open = turnKey(event);
    else if (open && turnKey(event) === open && (event.event === "turn-end" || abortedTurn(event))) open = undefined;
  }
  return open;
}

export function abortedTurn(event: StepEvent): boolean {
  return event.event === "tell-end" && event.outcome === "aborted";
}

/** The tell turns the session started and has not ended, for the tell-gap hook. Read without the lock. */
export function interruptedTurns(folder: string, step: string, launched: LaunchedSession): string[] {
  const turns = new Set<string>();
  for (const event of readEvents(folder, step)) {
    if (!fromSession(event, launched)) continue;
    if (event.event === "tell-start") turns.add(event.turn);
    if (event.event === "tell-end") turns.delete(event.turn);
  }
  return [...turns];
}

/** The log of a numbered review's native reviewer, beside the step logs. */
export const reviewLogName = ({ reviewNumber, boundary }: Pick<Review, "reviewNumber" | "boundary">) =>
  `reviews/${String(reviewNumber).padStart(2, "0")}-${boundary}`;

/** Appends what a reviewer's hook observed to its review's log, for a lent change, which holds the record lock. */
export function appendReviewObservation(folder: string, review: Review, observation: ReviewerObservation) {
  const file = logFile(folder, reviewLogName(review));
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...observation })}\n`);
}

/** A review's observations, oldest first, read again only once its log has grown. */
export function reviewObservationReader(folder: string, review: Review): () => ReviewerObservation[] {
  const file = logFile(folder, reviewLogName(review));
  let read: { observations: ReviewerObservation[]; size: number } = { observations: [], size: -1 };
  return () => {
    const size = existsSync(file) ? statSync(file).size : 0;
    if (size !== read.size)
      read = {
        size,
        observations: size ? readFileSync(file, "utf8").split("\n").flatMap(parseReviewLine) : [],
      };
    return read.observations;
  };
}

function parseReviewLine(line: string): ReviewerObservation[] {
  try {
    const value = JSON.parse(line) as ReviewerObservation | null;
    return typeof value?.event === "string" && typeof value.launch === "string" ? [value] : [];
  } catch {
    return [];
  }
}
