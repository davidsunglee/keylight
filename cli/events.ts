// A step's event log: <task folder>/.keylight-events/<step>.jsonl, one short
// JSON line per thing a supervised session's hooks, its delivery or its runner
// observed. The runner and hold commands read the step's state, and the supervisor's wait
// reads confirmed permission prompts. A line holds no prompt text or tool input.

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withRecordLock } from "../core/record-lock";
import { type TellAttempt, tellReference } from "../core/tells";
import { replayClaudeReports } from "./claude-tell";
import { HARNESSES, type HookObservation, hookKinds, isHookKind, stepHarness } from "./harness";
import { TaskRecord } from "./record";
import { nativeProgramStatus } from "./rex";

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

export function appendEvent(folder: string, step: string, observation: Observation) {
  // A prompt and automatic completion must agree on which arrived first.
  withRecordLock(folder, () => appendLockedEvent(folder, step, observation));
}

function appendLockedEvent(folder: string, step: string, observation: Observation) {
  if (recordedOutcome(folder, step, observation)) return;
  mkdirSync(join(folder, EVENTS_DIR), { recursive: true });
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

/** Reads under the decision or claim's record lock, including reports still in the original launch directory. */
export function tellAttemptReader(folder: string, step: string, read = eventReader(folder, step)) {
  return (attempt?: TellAttempt) => {
    if (attempt && !attempt.endedAt) {
      const launch = read().findLast(
        (e) => e.event === "launch" && e.occurrence === attempt.occurrence && e.launch === attempt.launch,
      );
      if (launch?.event === "launch" && launch.directory)
        replayClaudeReports(
          attempt.launch,
          launch.directory,
          folder,
          replayHook(folder, step, "claude", launch, appendLockedEvent),
        );
    }
    return read();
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

function foregroundReadiness(
  pane: string | undefined,
  server: string | undefined,
  activeTurn: () => boolean | undefined,
) {
  const native = pane && nativeProgramStatus(pane, "claude-code", server);
  if (!native) return "unknown";
  if (native.state === "blocked") return native.kind === "permission" ? "permission" : "question";
  const active = activeTurn();
  if (active) return "working";
  if (native.state === "idle" || native.state === "done" || (native.state === "working" && active === false))
    return "idle";
  return native.state === "working" ? "working" : "unknown";
}

function interruptedTurns(
  folder: string,
  step: string,
  occurrence: string | undefined,
  launch: string | undefined,
  session: string | undefined,
) {
  const turns = new Set<string>();
  for (const e of eventReader(folder, step)()) {
    if (e.occurrence !== occurrence || e.launch !== launch || e.session !== session) continue;
    if (e.event === "tell-start") turns.add(e.turn);
    if (e.event === "tell-end") turns.delete(e.turn);
  }
  for (const turn of turns)
    if (session) appendEvent(folder, step, { event: "tell-gap", session, turn, launch, occurrence });
  return [...turns];
}

function tellMatcher(folder: string, step: string, occurrence: string | undefined, launch: string | undefined) {
  const history = eventReader(folder, step);
  return (session: string, message: string, promptId?: string) => {
    const ref = tellReference(message);
    if (!occurrence || !launch || !ref) return;
    return TaskRecord.open(folder)?.matchTell(step, occurrence, launch, session, ref, message, (resumed) => {
      const sameLaunch = (e: StepEvent) => e.occurrence === occurrence && e.launch === launch && e.session === session;
      if (resumed) {
        const first = history().find((e) => e.event === "prompt" && sameLaunch(e));
        return promptId ? first?.event === "prompt" && first.promptId === promptId : !first;
      }
      return (
        !promptId ||
        history().some((e) => e.event === "tell-prompt" && sameLaunch(e) && e.ref === ref && e.promptId === promptId)
      );
    });
  };
}

export function tellObservationMonitor(record: TaskRecord, step: string, events: ReturnType<typeof eventReader>) {
  let nextCheck = Date.now() + 5000;
  return async (
    opening: ReturnType<TaskRecord["step"]>,
    foreground?: { launch: string; pane: string; directory?: string },
  ) => {
    if (!opening?.lastTell || !foreground?.directory || Date.now() < nextCheck) return;
    nextCheck = Date.now() + 5000;
    const runtime = opening.session && HARNESSES[opening.session.harness].tellRuntime;
    if (!runtime || !opening.session?.id || !opening.occurrence) return;
    const target = { ...foreground, session: opening.session.id, occurrence: opening.occurrence };
    const replay = replayHook(record.folder, step, opening.session.harness, target);
    runtime.replay(target.launch, foreground.directory, record.folder, replay);
    const watching = opening.observedTurn;
    if (watching?.launch === target.launch && !(await runtime.observesTurn(target, watching.turn)))
      appendEvent(record.folder, step, {
        event: "tell-gap",
        session: target.session,
        occurrence: target.occurrence,
        launch: target.launch,
        turn: watching.turn,
      });
    record.reconcileTellEvents(step, events());
  };
}

export function replayHook(
  folder: string,
  step: string,
  harness: string,
  { launch, occurrence }: { launch?: string; occurrence?: string },
  append = appendEvent,
) {
  const env = {
    KEYLIGHT_TASK_FOLDER: folder,
    KEYLIGHT_STEP: step,
    KEYLIGHT_HARNESS: harness,
    KEYLIGHT_STEP_LAUNCH: launch,
    KEYLIGHT_STEP_OCCURRENCE: occurrence,
  };
  return (kind: string, payload: string) => recordHook(kind, payload, env, append);
}

/**
 * `keylight step event <kind>`, run by a supervised session's hook with the
 * harness's payload on standard input. The runner names the harness, task
 * folder and step in the session's environment.
 */
export function recordHook(
  kind: string,
  payload: string,
  env: Record<string, string | undefined>,
  append = appendEvent,
): string | { output: string } | null {
  if (!isHookKind(kind)) return `unknown event "${kind}": expected ${hookKinds.join(", ")}`;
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
  const data = (parsed ?? {}) as {
    session_id?: string;
    pane?: string;
    foreground_turn?: string | null;
  };
  const matchTell = tellMatcher(folder, step, occurrence, launch);
  if (kind === "tell-readiness") {
    const activeTurn = () => {
      if (data.foreground_turn !== undefined) return data.foreground_turn !== null;
      const last = eventReader(folder, step)().findLast(
        (e) =>
          e.launch === launch &&
          e.occurrence === occurrence &&
          e.session === data.session_id &&
          (e.event === "prompt" || e.event === "turn-end"),
      );
      return last && last.event === "prompt";
    };
    return { output: foregroundReadiness(data.pane, env.KEYLIGHT_TELL_REX_SERVER, activeTurn) };
  }
  if (kind === "tell-gap") {
    if (launch && env.KEYLIGHT_TELL_DIRECTORY)
      harness.tellRuntime?.replay(launch, env.KEYLIGHT_TELL_DIRECTORY, folder, (kind, payload) =>
        recordHook(kind, payload, env),
      );
    return { output: JSON.stringify(interruptedTurns(folder, step, occurrence, launch, data.session_id)) };
  }
  const observation = harness.readHook(kind, parsed, matchTell);
  if (observation) {
    append(folder, step, { ...observation, occurrence, launch });
    if (observation.event === "tell-start") return { output: observation.ref };
  }
  return null;
}
