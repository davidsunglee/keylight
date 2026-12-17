// The runner's pass over an open step's supervised session, and how a runner
// starts on a step another runner left. The runner keeps its loop, its sleep,
// its reports to Rex and its harness; each pass here reads the record and the
// log, derives the step's state, caches it and says what the runner does next.

import type { ReviewsByBoundary } from "../../plugin/skills/review-loop/scripts/contracts";
import type { StepContext } from "./context";
import { deriveStepState, type StepDerivation } from "./derive";
import { recordedStep, type StepSession, type StepState, type StoredProgress } from "./stored";
import { type TellReadiness, tellReadiness } from "./tell-transitions";
import { reconcileAttempts, type TellAttempt } from "./tells";
import { captureStepToken, type StepToken } from "./token";
import { recordDerivedState, recordSession } from "./transitions";

/** How often the runner and `keylight task wait` look again. */
export const PASS_INTERVAL_MS = 250;

type Foreground = NonNullable<StepDerivation["foreground"]>;

/** The reviews the open occurrence started, as the pass read them, for the runner to drive. */
interface OpenReviews {
  occurrence: string;
  byBoundary: ReviewsByBoundary;
}

/** What the runner does next, with the state it reports, the live launch whose prompt reached its pane and the reviews it drives. */
export type RunnerAction = { state: StepState; foreground?: Foreground; reviews?: OpenReviews } & (
  | { do: "wait" }
  | { do: "submit-tell"; token: StepToken; live: TellReadiness }
  | { do: "conclude"; token: StepToken }
  /** Resume the recorded session in the occurrence read, with the waiting tells as its first message, the person's sending back, or nothing. */
  | {
      do: "resume";
      token: StepToken;
      session: string;
      occurrence?: string;
      carrying: "tells" | "sent-back" | "nothing";
    }
  /** A new session of the configured harness for the same occurrence. */
  | { do: "launch" }
  | { do: "stop"; problem: string }
);

/** How a runner starts on the step, given what the runner it replaces left. */
export type RunnerStart = { continuing: boolean } & (
  | { do: "launch" }
  | { do: "resume"; session: string; carrying: "sent-back" }
  /** A delivery or an answer stands that needs no session; the step reopens in `session`. */
  | { do: "wait"; session?: StepSession }
);

const sameState = (a: StepState | undefined, b: StepState) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a delivery waits for a release or an answer, or the step concludes, so no session is needed. */
const needsNoSession = (derived: StepDerivation | undefined) =>
  Boolean(derived?.conclude || derived?.state.is === "delivered" || derived?.awaitingDecision);

/** After the session exited with nothing left for it: resume it, or launch the configured harness. */
function afterExit(
  ctx: StepContext,
  current: ReturnType<typeof recordedStep>,
  derived: StepDerivation,
  token: StepToken,
): RunnerAction {
  const base = { state: derived.state };
  const previous = current?.session;
  const needsNewSession = previous !== undefined && previous.harness !== ctx.configured().launch?.harness;
  const id = needsNewSession ? undefined : previous?.id;
  if (!needsNewSession && !id)
    return { ...base, do: "stop", problem: "its session ended before its harness named it, so it cannot be resumed" };
  if (derived.cleanExit?.withdrawn && current?.queuedTell) {
    if (!id || !current.occurrence)
      return { ...base, do: "stop", problem: "the recorded conversation cannot be resumed with this harness" };
    return { ...base, do: "resume", token, session: id, occurrence: current.occurrence, carrying: "tells" };
  }
  if (!id) return { ...base, do: "launch" };
  const carrying = current?.queuedTell ? "nothing" : "sent-back";
  return { ...base, do: "resume", token, session: id, occurrence: current?.occurrence, carrying };
}

/**
 * One pass: reconciles the step's submission attempts with its log, derives
 * its state, caches it, and says what the runner does next. A delivery
 * waiting for a release or an answer needs no session.
 */
export function track(ctx: StepContext, { sessionRunning }: { sessionRunning: boolean }): RunnerAction {
  ctx.record.reload();
  ctx.reconcile();
  const log = ctx.log();
  const current = recordedStep(ctx.progress(), ctx.name);
  const derived = deriveStepState(log.events, ctx.opened(current), current);
  const token = captureStepToken(ctx.name, current, ctx.record.runner, log);
  if (derived.session && !current?.session?.id) recordSession(ctx, derived.session, current?.occurrence);
  if (!sameState(current?.state, derived.state)) recordDerivedState(ctx, derived.state, token);
  const reviews = current?.status === "open" && current.occurrence && current.reviews;
  const base = {
    state: derived.state,
    ...(derived.foreground && { foreground: derived.foreground }),
    ...(reviews && { reviews: { occurrence: current.occurrence!, byBoundary: reviews } }),
  };
  const queued = current?.queuedTell && !current.activeAttempt;
  if (queued && sessionRunning)
    return { ...base, do: "submit-tell", token, live: tellReadiness(ctx, current, derived) };
  if (derived.state.is === "problem") return { ...base, do: "stop", problem: derived.state.problem };
  if (derived.conclude) return { ...base, do: "conclude", token };
  const unattended =
    derived.state.is !== "delivered" &&
    !derived.awaitingDecision &&
    !current?.pendingTells &&
    !current?.freshAnswer &&
    !current?.checkingAnswer &&
    !sessionRunning;
  if (queued || unattended) return { ...afterExit(ctx, current, derived, token), ...base };
  return { ...base, do: "wait" };
}

/**
 * The attempts in the session launches of a runner that has gone: what the
 * step's log observed, and lost for the rest. A reviewer's attempts are left
 * to its review's log, since its pane outlives the runner.
 */
function reconcileLostLaunch(ctx: StepContext) {
  const { name } = ctx;
  const inLost = (attempt: TellAttempt) =>
    attempt.step === name && attempt.reviewNumber === undefined && !attempt.endedAt;
  if (!ctx.progress().tellAttempts?.some(inLost)) return;
  ctx.change((stored: StoredProgress) => {
    reconcileAttempts(stored.tellAttempts, name, ctx.log().events);
    for (const attempt of stored.tellAttempts ?? []) if (inLost(attempt)) attempt.lostLaunch = true;
  });
}

/**
 * How a runner starts on the step. What the session did under the runner this
 * one replaces counts when that runner died with the step open: an
 * outstanding tell or fresh decision keeps it open, a delivery that needs no
 * session stands without one, and a step that stopped at a problem relaunches.
 * `fresh` starts the step again; `resumeId` is the session the run resumes.
 */
export function recover(ctx: StepContext, { fresh, resumeId }: { fresh: boolean; resumeId?: string }): RunnerStart {
  ctx.record.reload();
  reconcileLostLaunch(ctx);
  const previous = fresh ? undefined : recordedStep(ctx.progress(), ctx.name);
  const continuing = previous?.status === "open";
  if (!continuing) return { continuing, do: "launch" };
  const replayed = deriveStepState(ctx.log().events, ctx.opened(previous), previous);
  const stands = (() => {
    if (previous.queuedTell) return Boolean(replayed.cleanExit?.withdrawn);
    if (replayed.conclude && previous.answer && previous.answer.outcome !== "open") return true;
    if (previous.state?.is === "problem") return false;
    return needsNoSession(replayed) || (resumeId !== undefined && replayed.session === resumeId);
  })();
  if (stands && (needsNoSession(replayed) || (previous.queuedTell && replayed.cleanExit?.withdrawn))) {
    const session = previous.session && { ...previous.session, id: replayed.session ?? previous.session.id };
    return { continuing, do: "wait", ...(session && { session }) };
  }
  // A session the person sent back while no runner ran is told so as it resumes.
  if (stands && resumeId && previous.answer?.outcome === "open")
    return { continuing, do: "resume", session: resumeId, carrying: "sent-back" };
  return { continuing, do: "launch" };
}
