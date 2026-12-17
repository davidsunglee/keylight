// Hook handling: `keylight step event`, the replay of a harness's report files
// into the step's event log, and the runner's watch on a tell's turn.

import { replayClaudeReports } from "./claude-tell";
import { HARNESSES, type Harness, type HookKind, hookKinds, isHookKind, stepHarness } from "./harness";
import { TaskRecord } from "./record";
import { nativeProgramStatus } from "./rex";
import {
  hasActiveTurn,
  interruptedTurns,
  logObservation,
  logReviewObservations,
  matchSubmission,
  passToTurn,
  type ReviewerReport,
  type TaskStep,
} from "./step-progress";

/**
 * Replays the report files Claude's tell mod left for the step's unended
 * submission attempts, each as an ordinary observation. Run before anything
 * resolves, claims or checks an attempt, since the module never calls a harness.
 */
export function replayTellReports(folder: string, step: TaskStep) {
  for (const { launch, directory, occurrence } of step.unendedLaunches())
    if (directory)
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

/**
 * Every 5 s while the foreground launch has an unended submission attempt,
 * replays the report files Claude's tell mod left in its directory, and logs
 * a gap once the harness no longer sees the watched turn working. A harness
 * without a mod loses the turn once its session reads idle after the turn's
 * last activity, as an interrupt that fires no Stop leaves it. The last
 * step's session stays open once it concludes, and a tell's turn in it can
 * still end. The runner's next pass reconciles.
 */
export function tellObservationMonitor(folder: string, step: TaskStep) {
  let nextCheck = Date.now() + 5000;
  return async (foreground?: { launch: string; pane: string; directory?: string; activityAt?: string }) => {
    if (!foreground || Date.now() < nextCheck) return;
    const launches = step.unendedLaunches();
    if (!launches.length) return;
    nextCheck = Date.now() + 5000;
    const unended = launches.find(({ launch }) => launch === foreground.launch);
    const harness = step.session()?.harness;
    if (!unended || !harness) return;
    const { session, occurrence, turn } = unended;
    const target = { ...foreground, session, occurrence };
    const lost = await losesTurn(folder, step.name, harness, target, turn);
    if (lost && turn)
      logObservation(folder, step.name, { event: "tell-gap", session, occurrence, launch: target.launch, turn });
  };
}

/**
 * Replays the launch's report files, then whether the harness has lost
 * `turn`: Claude's mod no longer sees it, or Codex went idle after its last
 * activity without a Stop.
 */
async function losesTurn(
  folder: string,
  step: string,
  harness: keyof typeof HARNESSES,
  target: {
    launch: string;
    pane: string;
    directory?: string;
    activityAt?: string;
    session: string;
    occurrence: string;
  },
  turn: string | undefined,
) {
  const { tellRuntime, turnInterrupted } = HARNESSES[harness];
  if (tellRuntime && target.directory)
    tellRuntime.replay(target.launch, target.directory, folder, replayHook(folder, step, harness, target));
  if (!turn) return false;
  if (tellRuntime) return !!target.directory && !(await tellRuntime.observesTurn(target, turn));
  return !!target.activityAt && !!turnInterrupted?.(target.pane, target.activityAt);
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

/** Logs a gap for each tell turn the session started and has not ended, and returns those turns. */
function logInterruptedTurns(folder: string, step: string, launched: Parameters<typeof interruptedTurns>[2]) {
  const turns = interruptedTurns(folder, step, launched);
  const { session, launch, occurrence } = launched;
  if (session)
    for (const turn of turns) logObservation(folder, step, { event: "tell-gap", session, turn, launch, occurrence });
  return turns;
}

/**
 * `keylight step event review`: logs a native reviewer's observations in its
 * review's own log, which only the step's recorded review for that launch can
 * take, and passes the tells waiting for the reviewer into its busy turn at
 * the point its hook reported, printed in its harness's form. Nothing here
 * reads the harness's payload or runs a round.
 */
export function recordReviewObservation(payload: string): string | { output: string } | null {
  let reported: { folder?: unknown; step?: unknown } & Partial<ReviewerReport>;
  try {
    reported = JSON.parse(payload);
  } catch {
    reported = {};
  }
  const { folder, step, observations, point } = reported;
  const record = typeof folder === "string" ? TaskRecord.open(folder) : null;
  const named = Array.isArray(observations) && observations.every((each) => typeof each?.launch === "string");
  if (!record || typeof step !== "string" || !named || (point && typeof point.launch !== "string"))
    return "keylight step event review is run by the hooks of a workflow review's reviewer";
  const passed = logReviewObservations(record, step, { observations, ...(point && { point }) });
  return passed ? { output: HARNESSES[passed.harness].contextOutput(passed.hook, passed.message) } : null;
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
  const launched = { occurrence, launch, session: data.session_id };
  if (kind === "tell-readiness") {
    const activeTurn = () =>
      data.foreground_turn !== undefined ? data.foreground_turn !== null : hasActiveTurn(folder, step, launched);
    return { output: foregroundReadiness(data.pane, env.KEYLIGHT_TELL_REX_SERVER, activeTurn) };
  }
  if (kind === "tell-gap") {
    if (launch && env.KEYLIGHT_TELL_DIRECTORY)
      harness.tellRuntime?.replay(launch, env.KEYLIGHT_TELL_DIRECTORY, folder, (kind, payload) =>
        recordHook(kind, payload, env),
      );
    return { output: JSON.stringify(logInterruptedTurns(folder, step, launched)) };
  }
  const passed = passMidTurn(harness, kind, parsed, { folder, step, occurrence, launch });
  // A Stop that continued its turn passes the tells instead of ending it.
  if (passed?.continued) {
    logObservation(folder, step, { ...passed.continued, occurrence, launch });
    return { output: passed.output };
  }
  const observation = harness.readHook(kind, parsed, (session, message, promptId) =>
    matchSubmission(folder, step, { occurrence, launch, session, message, promptId }),
  );
  if (observation) {
    logObservation(folder, step, { ...observation, occurrence, launch });
    if (observation.event === "tell-start") return { output: observation.ref };
  }
  return passed ? { output: passed.output } : null;
}

/**
 * Claims the step's waiting tells for the busy turn a top-level tool hook or
 * Stop fired in, and returns what the hook prints to pass them, when it can
 * carry them whole. The claim is recorded before the words leave this process.
 */
function passMidTurn(
  harness: Harness,
  kind: HookKind,
  payload: unknown,
  { folder, step, occurrence, launch }: { folder: string; step: string; occurrence?: string; launch?: string },
) {
  const point = harness.turnHook(kind, payload);
  if (!point) return undefined;
  const passed = passToTurn(folder, step, { ...point, occurrence, launch });
  if (!passed) return undefined;
  const output = harness.contextOutput(point.hook, passed.message);
  const { session, turn } = point;
  const continued = point.hook === "stop" && { event: "tell-continue" as const, session, turn, ref: passed.ref };
  return { output, ...(continued && { continued }) };
}
