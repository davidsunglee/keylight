// A step's event log: <task folder>/.keylight-events/<step>.jsonl, one short
// JSON line per thing a supervised session's hooks, its delivery or its runner
// observed. The runner and hold commands read the step's state, and the supervisor's wait
// reads confirmed permission prompts. A line holds no prompt text or tool input.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
  | { event: "tell-end"; session: string; turn: string; outcome: string }
  /** A prompt reached the session: one the person typed, or one the harness wrote, such as a sub-agent's return. */
  | { event: "prompt"; session?: string; by: "person" | "harness"; promptId?: string; turn?: string; ref?: string }
  /** The session's turn ended, with this much background work still running, `agents` naming its sub-agents. */
  | ({ event: "turn-end"; session?: string; turn?: string } & StillRunning)
  /** A permission request appeared, or a tool call finished: `request` names the call, `agent` its sub-agent. */
  | { event: "permission" | "tool-end"; session?: string; agent?: string; request: string }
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
  withRecordLock(folder, () => {
    if (recordedOutcome(folder, step, observation)) return;
    mkdirSync(join(folder, EVENTS_DIR), { recursive: true });
    appendFileSync(logFile(folder, step), `${JSON.stringify({ at: new Date().toISOString(), ...observation })}\n`);
  });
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

export interface PermissionPrompt {
  step: string;
  id: string;
  at: string;
  pane?: string;
}

function nextPermissionPrompt(events: StepEvent[], step: string, reported: string | undefined) {
  const last = events.findIndex((event) => event.event === "permission-prompt" && event.id === reported);
  let pane: string | undefined;
  let occurrence: string | undefined;
  for (const [index, event] of events.entries()) {
    if (event.event === "launch") ({ pane, occurrence } = event);
    if (index > last && event.event === "permission-prompt" && event.occurrence === occurrence)
      return { step, id: event.id, at: event.at, pane };
  }
}

export function stepEventReader(folder: string) {
  const readers = new Map<string, ReturnType<typeof eventReader>>();
  return (step: string) => {
    let read = readers.get(step);
    if (!read) {
      read = eventReader(folder, step);
      readers.set(step, read);
    }
    return read();
  };
}

/** The next confirmed prompt in the task, even if its step has since moved on. */
export function permissionPromptReader(read: ReturnType<typeof stepEventReader>) {
  return (steps: string[], reported: Readonly<Record<string, string>>): PermissionPrompt | undefined => {
    let earliest: PermissionPrompt | undefined;
    for (const step of steps) {
      const next = nextPermissionPrompt(read(step), step, reported[step]);
      if (next && (!earliest || next.at < earliest.at)) earliest = next;
    }
    return earliest;
  };
}
