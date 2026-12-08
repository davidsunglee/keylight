// Hook handling: `keylight step event`, the replay of a harness's report files
// into the step's event log, and the runner's watch on a tell's turn.

import { replayClaudeReports } from "./claude-tell";
import { HARNESSES, hookKinds, isHookKind, stepHarness } from "./harness";
import { nativeProgramStatus } from "./rex";
import { eventReader, logObservation, matchSubmission, type TaskStep } from "./step-progress";

/**
 * Replays the report files Claude's tell mod left for the step's unended
 * submission attempts, each as an ordinary observation. Run before anything
 * resolves, claims or checks an attempt, since the module never calls a harness.
 */
export function replayTellReports(folder: string, step: TaskStep) {
  for (const { launch, directory, occurrence } of step.unendedLaunches())
    replayClaudeReports(launch, directory, folder, replayHook(folder, step.name, "claude", { launch, occurrence }));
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
    if (session) logObservation(folder, step, { event: "tell-gap", session, turn, launch, occurrence });
  return [...turns];
}

/**
 * Every 5 s while a tell's turn is watched, replays the report files Claude's
 * tell mod left in the foreground launch's directory, and logs a gap once the
 * harness no longer sees the turn working. The runner's next pass reconciles.
 */
export function tellObservationMonitor(folder: string, step: TaskStep) {
  let nextCheck = Date.now() + 5000;
  let opened: ReturnType<TaskStep["recorded"]>;
  return async (foreground?: { launch: string; pane: string; directory?: string }) => {
    const current = step.recorded();
    // The last step's session stays open once it concludes, and a tell's turn in it can still end.
    if (current?.status === "open") opened = current;
    const recorded = opened;
    if (!foreground?.directory || Date.now() < nextCheck || !recorded?.lastTell) return;
    nextCheck = Date.now() + 5000;
    const runtime = recorded.session && HARNESSES[recorded.session.harness].tellRuntime;
    if (!runtime || !recorded.session?.id || !recorded.occurrence) return;
    const target = { ...foreground, session: recorded.session.id, occurrence: recorded.occurrence };
    runtime.replay(
      target.launch,
      foreground.directory,
      folder,
      replayHook(folder, step.name, recorded.session.harness, target),
    );
    const watching = recorded.observedTurn;
    if (watching?.launch === target.launch && !(await runtime.observesTurn(target, watching.turn)))
      logObservation(folder, step.name, {
        event: "tell-gap",
        session: target.session,
        occurrence: target.occurrence,
        launch: target.launch,
        turn: watching.turn,
      });
  };
}

export function replayHook(
  folder: string,
  step: string,
  harness: string,
  { launch, occurrence }: { launch?: string; occurrence?: string },
) {
  const env = {
    KEYLIGHT_TASK_FOLDER: folder,
    KEYLIGHT_STEP: step,
    KEYLIGHT_HARNESS: harness,
    KEYLIGHT_STEP_LAUNCH: launch,
    KEYLIGHT_STEP_OCCURRENCE: occurrence,
  };
  return (kind: string, payload: string) => recordHook(kind, payload, env);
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
  const observation = harness.readHook(kind, parsed, (session, message, promptId) =>
    matchSubmission(folder, step, { occurrence, launch, session, message, promptId }),
  );
  if (observation) {
    logObservation(folder, step, { ...observation, occurrence, launch });
    if (observation.event === "tell-start") return { output: observation.ref };
  }
  return null;
}
