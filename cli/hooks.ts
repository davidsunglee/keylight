// Hook handling: `keylight step event`, the replay of a harness's report files
// into the step's event log, and the runner's watch on a tell's turn.

import { replayClaudeReports } from "./claude-tell";
import { HARNESSES, hookKinds, isHookKind, stepHarness } from "./harness";
import { TaskRecord } from "./record";
import { nativeProgramStatus } from "./rex";
import {
  appendEvent,
  appendLockedEvent,
  eventReader,
  type StepEvent,
  type TellAttempt,
  tellReference,
} from "./step-progress";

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
