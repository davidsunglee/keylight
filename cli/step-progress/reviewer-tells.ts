// The person's tells for a numbered review's native reviewer once accepted:
// claimed into the prompt the runner's driver gives the reviewer, and
// observed through the review's own log rather than the step's.

import type { Review, ReviewerObservation } from "../../plugin/skills/review-loop/scripts/contracts";
import type { StepContext } from "./context";
import { now, type StoredProgress } from "./stored";
import { recipientTellState } from "./tell-state";
import {
  noteReceipt,
  observeAttempt,
  submissionDigest,
  type TellAttempt,
  type TellObservation,
  takeWaitingTells,
} from "./tells";

/** Reads a review's observations, oldest first. */
type ReadObservations = (review: Review) => ReviewerObservation[];

/**
 * A reviewer's observations as the tell rules read a session's events. An
 * interrupt ends the turn, a prompt that opens another turn while one is
 * open loses the open one, and a launch that no longer holds the review has
 * exited for its attempts.
 */
function asTellObservations(observations: ReviewerObservation[], attempt: TellAttempt, live: boolean) {
  const open = new Map<string, string>();
  const events: TellObservation[] = observations.flatMap((observation): TellObservation[] => {
    const { launch, session, turn } = observation;
    const at = { at: observation.at ?? "", occurrence: attempt.occurrence, launch, session, turn };
    const conversation = `${launch}\n${session}`;
    const ended = () => {
      if (open.get(conversation) === turn) open.delete(conversation);
    };
    switch (observation.event) {
      case "prompt": {
        const replaced = open.get(conversation);
        open.set(conversation, turn);
        const prompt: TellObservation = {
          ...at,
          event: "prompt",
          promptId: turn,
          ...(observation.ref && { ref: observation.ref }),
        };
        // Claude Code reports no interrupt, so the open turn's end is unknown, not observed.
        return replaced && replaced !== turn ? [{ ...at, event: "tell-gap", turn: replaced }, prompt] : [prompt];
      }
      case "turn-end":
        ended();
        return [{ ...at, event: "turn-end" }];
      case "interrupt":
        ended();
        return [{ ...at, event: "tell-end", outcome: "interrupted" }];
      default:
        return [];
    }
  });
  if (!live) events.push({ event: "exit", at: now(), occurrence: attempt.occurrence, launch: attempt.launch });
  return events;
}

const reviewOf = (stored: StoredProgress, step: string, reviewNumber: number | undefined) =>
  Object.values(stored.reviews?.[step] ?? {}).find((review) => review?.reviewNumber === reviewNumber);

/** The events a reviewer's attempt is observed by: its review's log, and an exit once its launch no longer holds the review. */
export function reviewerTellEvents(stored: StoredProgress, attempt: TellAttempt, read: ReadObservations) {
  const review = reviewOf(stored, attempt.step, attempt.reviewNumber);
  const live = review?.current.launch?.launchId === attempt.launch || review?.pane?.launchId === attempt.launch;
  return asTellObservations(review ? read(review) : [], attempt, live);
}

/** A prompt attempt the reviewer took another turn instead of: its receipt is uncertain. */
function missedPrompt(attempt: TellAttempt, observations: TellObservation[]) {
  if (attempt.hook || attempt.turn || attempt.receipt !== "queued" || !attempt.at) return false;
  const since = attempt.at;
  const other = observations.some(
    (event) =>
      event.event === "prompt" &&
      event.launch === attempt.launch &&
      event.session === attempt.session &&
      event.ref !== attempt.ref &&
      event.at > since,
  );
  if (!other) return false;
  attempt.receipt = "uncertain";
  attempt.problem = "the reviewer began another turn without the prompt that carried it";
  return true;
}

/** Folds what each review's log observed into the step's unended reviewer attempts, and says whether any changed. */
export function reconcileReviewerAttempts(stored: StoredProgress, step: string, read: ReadObservations) {
  let changed = false;
  for (const attempt of stored.tellAttempts ?? []) {
    if (attempt.step !== step || attempt.reviewNumber === undefined || attempt.endedAt) continue;
    const events = reviewerTellEvents(stored, attempt, read);
    if (observeAttempt(attempt, events)) changed = true;
    if (missedPrompt(attempt, events)) changed = true;
  }
  return changed;
}

/** Where a prompt to the reviewer goes, as the driver names it. */
interface SteeringPrompt {
  launchId: string;
  session: string;
  request: string;
}

/**
 * The tells for the reviewers of the reviews the open `occurrence` started,
 * for the runner's driver: whether any wait, and their claim into the prompt
 * that carries them, refused once the review, its round's request or its
 * launch changed.
 */
export function reviewerSteering(ctx: StepContext, occurrence: string) {
  const { name } = ctx;
  const recipient = (review: Review) => ({ step: name, occurrence, reviewNumber: review.reviewNumber });
  /** Whether the occurrence is still open and the review still on the round's request in the launch the prompt goes to. */
  const stillPrompting = (stored: StoredProgress, review: Review, to: SteeringPrompt) => {
    const open = stored.steps[name];
    const current = stored.reviews?.[name]?.[review.boundary]?.current;
    return (
      open?.status === "open" &&
      open.occurrence === occurrence &&
      stored.reviews?.[name]?.[review.boundary]?.reviewNumber === review.reviewNumber &&
      !current?.accepted &&
      current?.requestId === to.request &&
      current.launch?.launchId === to.launchId
    );
  };
  return {
    waiting: (review: Review) => !!recipientTellState(ctx.progress(), recipient(review)).queuedTell,

    claim(review: Review, to: SteeringPrompt, line: (ref: string) => string) {
      let steered: { ref: string; line: string; words: string[] } | "waiting" | undefined;
      ctx.change((stored) => {
        if (!stillPrompting(stored, review, to)) return false;
        const reconciled = reconcileReviewerAttempts(stored, name, (each) => ctx.reviewObservations(each));
        const state = recipientTellState(stored, recipient(review));
        if (state.activeAttempt) steered = state.queuedTell ? "waiting" : undefined;
        const taken = !state.activeAttempt && takeWaitingTells(stored, recipient(review));
        if (!taken) return reconciled;
        const prompt = line(taken.ref);
        stored.tellAttempts ??= [];
        stored.tellAttempts.push({
          ref: taken.ref,
          ...recipient(review),
          request: to.request,
          launch: to.launchId,
          session: to.session,
          tells: taken.waiting.map((tell) => tell.id),
          at: now(),
          resumeDigest: submissionDigest(prompt),
        });
        steered = { ref: taken.ref, line: prompt, words: taken.waiting.map((tell) => tell.text) };
      });
      return steered;
    },

    received(ref: string, receipt: { receipt: "queued" | "failed"; problem?: string }) {
      ctx.change((stored) => noteReceipt(stored, ref, receipt));
    },
  };
}
