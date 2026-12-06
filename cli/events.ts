// A step's event log: <task folder>/.keylight-events/<step>.jsonl, one short
// JSON line per thing a supervised session's hooks, its delivery or its runner
// observed. The runner and hold commands read the step's state, and the supervisor's wait
// reads confirmed permission prompts. A line holds no prompt text or tool input.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withRecordLock } from "../core/record-lock";
import { tellReference } from "../core/tells";
import { type HookObservation, isHookKind, stepHarness } from "./harness";
import { TaskRecord } from "./record";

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

export function appendEvent(folder: string, step: string, observation: Observation) {
  // A prompt and automatic completion must agree on which arrived first.
  withRecordLock(folder, () => {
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
  return readFileSync(file, "utf8")
    .split("\n")
    .map(parseLine)
    .filter((event) => event !== null);
}

/**
 * The step's events as `readEvents` gives them, read again only when the log's
 * size has changed: a long step logs thousands of lines, and most passes find
 * nothing new.
 */
export function eventReader(folder: string, step: string): () => StepEvent[] {
  let size = -1;
  let events: StepEvent[] = [];
  return () => {
    const now = existsSync(logFile(folder, step)) ? statSync(logFile(folder, step)).size : 0;
    if (now !== size) [size, events] = [now, readEvents(folder, step)];
    return events;
  };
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

/**
 * `keylight step event <kind>`, run by a supervised session's hook with the
 * harness's payload on standard input. The runner names the harness, task
 * folder and step in the session's environment.
 */
export function recordHook(kind: string, payload: string, env: Record<string, string | undefined>): string | null {
  if (!isHookKind(kind))
    return `unknown event "${kind}": expected prompt, turn-end, permission, permission-prompt or tool-end`;
  const harness = stepHarness(env);
  const folder = env.KEYLIGHT_TASK_FOLDER;
  const step = env.KEYLIGHT_STEP;
  if (!harness || !folder || !step) return "keylight step event is run by the hooks of a supervised step's session";
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(payload);
  } catch {
    // Hooks that need no payload to identify the event still report it.
  }
  const occurrence = env.KEYLIGHT_STEP_OCCURRENCE;
  const launch = env.KEYLIGHT_STEP_LAUNCH;
  const matchTell = (session: string, message: string) => {
    const ref = tellReference(message);
    return occurrence && launch && ref
      ? TaskRecord.open(folder)?.matchTell(step, occurrence, launch, session, ref, message)
      : undefined;
  };
  const observation = harness.readHook(kind, parsed, matchTell);
  if (observation) appendEvent(folder, step, { ...observation, occurrence, launch });
  return null;
}
