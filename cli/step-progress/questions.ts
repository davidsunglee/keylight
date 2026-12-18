// What callers ask about a step: whether it is open or done, its recorded
// session and latest launch, what the supervisor needs to hear, what status
// prints, the launches whose report files the harness side replays, and
// across steps, the next confirmed permission prompt.

import type { Review } from "../../plugin/skills/review-loop/scripts/contracts";
import { awaitingTrust } from "../../plugin/skills/review-loop/scripts/lifecycle";
import type { StepContext } from "./context";
import type { StepEvent } from "./log";
import {
  canAskForAnswer,
  recordedSession,
  recordedStep,
  reviewBoundary,
  reviewStillOpen,
  type StepState,
} from "./stored";
import { recipientTellState } from "./tell-state";
import { tellStatus } from "./tells";

/** Whether the step is absent, open or done, when its entry last changed, and for a done step the answer that ended it. */
export type StepStatus =
  | { is: "absent" }
  | { is: "open"; changedAt: string }
  | { is: "done"; changedAt: string; confirmed?: "done" | "done-stop" };

export function stepStatus(ctx: StepContext): StepStatus {
  const step = ctx.progress().steps[ctx.name];
  if (!step) return { is: "absent" };
  if (step.status === "open") return { is: "open", changedAt: step.changedAt };
  const outcome = step.answer?.outcome;
  return { is: "done", changedAt: step.changedAt, ...(outcome && outcome !== "open" && { confirmed: outcome }) };
}

export function stepSession(ctx: StepContext) {
  return recordedSession(ctx.progress().steps[ctx.name]);
}

/** The step's latest launch, whose tell runtime a runner starting on the step closes. */
export function lastLaunch(ctx: StepContext): { launch: string; directory?: string; occurrence?: string } | undefined {
  const launch = ctx.log().events.findLast((event) => event.event === "launch");
  if (launch?.event !== "launch" || !launch.launch) return undefined;
  const { directory, occurrence } = launch;
  return { launch: launch.launch, ...(directory && { directory }), ...(occurrence && { occurrence }) };
}

/** What the supervisor needs to hear about an open step. `key` is the same for two conditions that need no second report. */
export type StepCondition = { key: string } & (
  | { is: "problem"; problem: string }
  | { is: "confirmation"; deliveredAt: string }
  | { is: "permission"; request: string }
  | { is: "fresh-answer" }
  /** A native reviewer of the step asks the person to trust its checkout, as `line` says. */
  | { is: "reviewer-trust"; line: string }
  | { is: "held"; delivered: boolean }
  | { is: "stalled" }
  | { is: "not-started" }
  | { is: "working" }
  | { is: "waiting" }
);

/** How a fresh completion decision after the step's tell `tell` is named once the supervisor heard about it. */
export const freshAnswerKey = (step: string, tell: string | undefined) => `${step}:fresh-answer:${tell}`;

/**
 * The open step's condition from the state its runner cached, or null while
 * nothing about it is for the supervisor: a delivery or stall that waits on a
 * tell or an answer check. A working or waiting step whose native reviewer
 * asks to be trusted is that. Null for a step that is not open.
 */
export function stepCondition(ctx: StepContext): StepCondition | null {
  const { name } = ctx;
  const current = recordedStep(ctx.progress(), name);
  if (current?.status !== "open") return null;
  const { state = { is: "working" }, heldAt, problemAt } = current;
  const key = `${name}:${state.is}`;
  if (state.is === "problem") return { key: problemAt ? `${key}:${problemAt}` : key, ...state };
  const canAsk = canAskForAnswer(current);
  if (!canAsk && (state.is === "delivered" || state.is === "stalled")) return null;
  if (state.is === "delivered") return { key: `${key}:${state.at}`, is: "confirmation", deliveredAt: state.at };
  if (state.is === "permission") return { key: `${key}:${state.request}`, ...state };
  if (current.freshAnswer && canAsk) return { key: freshAnswerKey(name, current.lastTell), is: "fresh-answer" };
  if (state.is === "held") return { key: `${key}:${heldAt}${state.delivered ? ":delivered" : ""}`, ...state };
  return reviewerTrust(ctx, state) ?? { key, ...state };
}

/** The native reviewer of a working or waiting step whose pane asks the person to trust its checkout, by its review and round. */
function reviewerTrust(ctx: StepContext, state: StepState): StepCondition | undefined {
  if (state.is !== "working" && state.is !== "waiting") return undefined;
  const { name } = ctx;
  for (const review of Object.values(ctx.progress().reviews?.[name] ?? {})) {
    const launch = review?.current.launch;
    if (!review || !launch?.askingTrust || !launch.pane) continue;
    return {
      key: `${name}:reviewer-trust:${review.reviewNumber}:${review.current.round}`,
      is: "reviewer-trust",
      line: awaitingTrust(`${name}'s ${review.boundary} reviewer`, launch.pane, launch.askingTrust),
    };
  }
}

interface TellReviewer {
  reviewNumber: number;
  boundary?: string;
  closed?: true;
}

/** The checkout a review's native reviewer asks the person to trust, and the pane it asks in. */
function trustAsked({ current: { launch } }: Review): { trust?: string; pane?: string } {
  return launch?.askingTrust && launch.pane ? { trust: launch.askingTrust, pane: launch.pane } : {};
}

/** Where a review's current round stands, as status names it. */
function roundState({ current }: Review) {
  if (current.accepted) return current.accepted.verdict;
  if (current.lost) return "lost";
  if (current.awaitingDecision) return "awaiting decision";
  if (current.launch?.askingTrust) return "awaiting trust";
  if (current.launch) return "reviewing";
  return current.problem ? "stopped" : "requested";
}

/**
 * What `keylight task status` states of the step: its cached state while
 * open, a fresh answer it awaits, the current review of each boundary, with
 * the checkout and pane of a reviewer that asks to be trusted, and its
 * tells, each naming the reviewer it is for, which is closed once its review
 * is clean or gone.
 */
export function stepFacts(ctx: StepContext) {
  const stored = ctx.progress();
  const current = recordedStep(stored, ctx.name);
  const state = current?.status === "open" ? current.state : undefined;
  /** The reviewer a tell is for, by its review's boundary, closed once no prompt can reach it. */
  const reviewerOf = (reviewNumber: number | undefined): { reviewer?: TellReviewer } => {
    if (reviewNumber === undefined) return {};
    const boundary = reviewBoundary(stored, ctx.name, reviewNumber);
    const closed = !reviewStillOpen(stored.reviews?.[ctx.name], reviewNumber);
    return { reviewer: { reviewNumber, ...(boundary && { boundary }), ...(closed && { closed }) } };
  };
  const reviews = Object.values(stored.reviews?.[ctx.name] ?? {}).flatMap((review) =>
    review
      ? [
          {
            boundary: review.boundary,
            reviewNumber: review.reviewNumber,
            round: review.current.round,
            state: roundState(review),
            ...(review.current.awaitingDecision && { decisionRef: review.current.awaitingDecision }),
            ...trustAsked(review),
          },
        ]
      : [],
  );
  const tells = tellStatus(stored, ctx.name).map((tell) => ({ ...tell, ...reviewerOf(tell.reviewNumber) }));
  return {
    ...(state && { state: state.is }),
    ...(state?.is === "problem" && { problem: state.problem }),
    ...(current?.freshAnswer && { freshAnswer: true as const }),
    ...(reviews.length && { reviews }),
    tells,
  };
}

/** A launch with an unended submission attempt, and the turn of the attempt the runner watches in it. */
interface UnendedLaunch {
  launch: string;
  directory?: string;
  occurrence: string;
  session: string;
  turn?: string;
}

/** The step session's launches whose report files can still settle an unended submission attempt, for the harness side to replay or watch. */
export function unendedLaunches(ctx: StepContext): UnendedLaunch[] {
  const stored = ctx.progress();
  const launches = new Map<string, UnendedLaunch>();
  for (const attempt of stored.tellAttempts ?? []) {
    if (attempt.step !== ctx.name || attempt.reviewNumber !== undefined) continue;
    if (attempt.endedAt || launches.has(attempt.launch)) continue;
    const { launch, occurrence, session } = attempt;
    const { events } = ctx.log();
    const launched = events.findLast((e) => e.event === "launch" && e.occurrence === occurrence && e.launch === launch);
    const directory = launched?.event === "launch" ? launched.directory : undefined;
    const watched = recipientTellState(stored, { step: ctx.name, occurrence }).observedTurn;
    launches.set(launch, {
      launch,
      ...(directory && { directory }),
      occurrence,
      session,
      ...(watched?.launch === launch && { turn: watched.turn }),
    });
  }
  return [...launches.values()];
}

export interface PermissionPrompt {
  step: string;
  id: string;
  at: string;
  pane?: string;
}

/** The step's first confirmed prompt after the one last reported, from the occurrence of the launch it came from. */
export function permissionPromptIn(
  events: StepEvent[],
  step: string,
  reported: string | undefined,
): PermissionPrompt | undefined {
  const last = events.findIndex((event) => event.event === "permission-prompt" && event.id === reported);
  let pane: string | undefined;
  let occurrence: string | undefined;
  for (const [index, event] of events.entries()) {
    if (event.event === "launch") ({ pane, occurrence } = event);
    if (index > last && event.event === "permission-prompt" && event.occurrence === occurrence)
      return { step, id: event.id, at: event.at, pane };
  }
}
