// Tells for two recipients through the step progress module's entrance: the
// session of an implementation step and the native reviewer of its review.
// One tell history serves both; each keeps its own claims, turns and
// receipts, and any outstanding tell holds the step open.

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Review } from "../../plugin/skills/review-loop/scripts/contracts";
import { awaitRound } from "../../plugin/skills/review-loop/scripts/drive-round";
import { digest } from "../../plugin/skills/review-loop/scripts/findings-format";
import { acknowledgeAttempt, type LiveTellTarget, passToTurn } from "../step-progress";
import type { RecordWithSteps } from "./run-support";
import {
  acceptTell,
  BOUNDARY,
  CAPACITY,
  CONVERSATION,
  LAUNCH,
  reviewedStep,
  REVIEWED_STEP as STEP,
} from "./step-progress-support";

/** A tool hook of the step's busy session in `turn`, as its harness reports it. */
function sessionHook(folder: string, target: LiveTellTarget, turn: string) {
  const { occurrence, launch, session } = target;
  return passToTurn(folder, STEP, { hook: "tool", session, turn, capacity: CAPACITY, occurrence, launch });
}

function sessionAck(record: RecordWithSteps, target: LiveTellTarget, ref: string) {
  const { occurrence, launch, session } = target;
  return acknowledgeAttempt(record.folder, STEP, { occurrence, launch, session }, ref);
}

const midTurnRef = (message: string | undefined) => /Keylight tell attempt ([0-9a-f]{8})/.exec(message ?? "")?.[1];

describe("routing tells to two recipients", () => {
  test("each recipient claims only its own tells, in its own busy turn, behind its own unacknowledged attempt", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    const told = fx.review().current.requestId;

    const first = fx.tellReviewer("Check the error paths too.");
    expect(fx.review().current.requestId).not.toBe(told);
    const second = acceptTell(fx.record, fx.target, "Rename the flag.");

    const toSession = sessionHook(fx.demo.folder, fx.target, "t1");
    expect(toSession?.message).toContain("Rename the flag.");
    expect(toSession?.message).not.toContain("error paths");
    expect(fx.reviewerHook([], { turn: "r9" })).toBeUndefined();
    const toReviewer = fx.reviewerHook([], { turn: "r1" });
    expect(toReviewer?.message).toContain("Check the error paths too.");
    expect(toReviewer?.message).not.toContain("Rename the flag.");
    expect(toReviewer?.message).toContain(`/private/review/findings-${fx.review().current.requestId}.json`);
    const reviewerRef = midTurnRef(toReviewer?.message)!;
    expect(toReviewer?.message).toContain(`/private/review/acknowledgement-${reviewerRef}`);
    expect(toReviewer?.harness).toBe("codex");

    // A second tell waits behind the first until the reviewer acknowledges it, in that turn and launch only.
    const third = fx.tellReviewer("And the retries.");
    expect(fx.reviewerHook([], { turn: "r1" })).toBeUndefined();
    fx.reviewerHook([{ event: "acknowledgement", ref: reviewerRef, turn: "r1", launch: "forged" }]);
    fx.reviewerHook([{ event: "acknowledgement", ref: reviewerRef, turn: "r2" }]);
    expect(fx.reviewerHook([], { turn: "r1" })).toBeUndefined();
    fx.reviewerHook([{ event: "acknowledgement", ref: reviewerRef, turn: "r1" }]);
    const again = fx.reviewerHook([], { turn: "r1" });
    expect(again?.message).toContain("And the retries.");
    fx.reviewerHook([{ event: "acknowledgement", ref: midTurnRef(again?.message)!, turn: "r1" }]);

    // The session's own acknowledgement settles only its attempt.
    const sessionRef = midTurnRef(toSession?.message)!;
    expect(() => sessionAck(fx.record, fx.target, reviewerRef)).toThrow(`No tell attempt ${reviewerRef}`);
    expect(sessionAck(fx.record, fx.target, sessionRef)).toContain("Acknowledged");

    expect(fx.tells().map(({ id, state, reviewer }) => [id, state, reviewer])).toEqual([
      [first, "ack received", { reviewNumber: 1, boundary: BOUNDARY }],
      [second, "ack received", undefined],
      [third, "ack received", { reviewNumber: 1, boundary: BOUNDARY }],
    ]);
    fx.reviewerEnds("r1");
    expect(
      fx
        .tells()
        .filter((tell) => tell.reviewer)
        .map(({ state }) => state),
    ).toEqual(["turn ended", "turn ended"]);
  });

  test("a Stop that passes tells continues the reviewer's turn once, instead of ending it", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.tellReviewer("Look at the tests.");
    const passed = fx.reviewerHook([{ event: "turn-end", turn: "r1", background: 0 }], { hook: "stop", turn: "r1" });
    expect(passed?.hook).toBe("stop");
    const events = fx.reviews.observations(fx.review()).map(({ event }) => event);
    expect(events.slice(-1)).toEqual(["tell-continue"]);
    fx.tellReviewer("And the docs.");
    expect(fx.reviewerHook([], { hook: "stop", turn: "r1" })).toBeUndefined();
  });

  test("the driver claims an idle reviewer's tells into one prompt, which counts only as its whole text", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.reviewerEnds("r1");
    fx.tellReviewer("Focus on the parser.");
    const review = fx.review();
    const to = { launchId: LAUNCH, session: CONVERSATION, request: review.current.requestId };
    expect(fx.reviews.steering.waiting(review)).toBe(true);
    expect(fx.reviews.steering.claim(review, { ...to, request: "stale" }, (ref) => `prompt ${ref}`)).toBeUndefined();
    const claimed = fx.reviews.steering.claim(review, to, (ref) => `Read it. It carries tell attempt ${ref}.`);
    if (typeof claimed !== "object") throw new Error("nothing was claimed");
    expect(claimed.words).toEqual(["Focus on the parser."]);
    fx.tellReviewer("Also the lexer.");
    expect(fx.reviews.steering.claim(fx.review(), { ...to, request: fx.review().current.requestId }, String)).toBe(
      "waiting",
    );
    fx.reviews.steering.received(claimed.ref, { receipt: "queued" });

    fx.reviewerHook([{ event: "prompt", turn: "r2", ref: claimed.ref, digest: digest("something else") }]);
    expect(fx.reviews.observations(fx.review()).at(-1)).not.toHaveProperty("ref");
    // A prompt that is not the attempt's whole text is another prompt, which leaves its receipt uncertain until its own arrives.
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain" });
    fx.reviewerHook([{ event: "prompt", turn: "r3", ref: claimed.ref, digest: digest(claimed.line) }]);
    expect(fx.tells()[0]).toMatchObject({ state: "turn started", turn: "r3" });
    fx.reviewerEnds("r3");
    expect(fx.tells()[0]).toMatchObject({ state: "turn ended" });
  });

  test("a turn a prompt carried that another prompt replaces before it ends asks for a decision, which frees the reviewer's next tell", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.reviewerEnds("r1");
    fx.tellReviewer("Focus on the parser.");
    const review = fx.review();
    const to = { launchId: LAUNCH, session: CONVERSATION, request: review.current.requestId };
    const claimed = fx.reviews.steering.claim(review, to, (ref) => `Read it. It carries tell attempt ${ref}.`);
    if (typeof claimed !== "object") throw new Error("nothing was claimed");
    fx.reviews.steering.received(claimed.ref, { receipt: "queued" });
    fx.reviewerHook([{ event: "prompt", turn: "r2", ref: claimed.ref, digest: digest(claimed.line) }]);
    expect(fx.tells()[0]).toMatchObject({ state: "turn started", turn: "r2" });

    // Claude Code reports no interrupt: the person stops turn r2 and types in the pane.
    Bun.sleepSync(2);
    fx.reviewerTurn("r3", "The person typed this.");
    fx.reviewerEnds("r3");
    expect(fx.tells()[0]).toMatchObject({ state: "turn end uncertain", decisionRef: `${claimed.ref}/2` });
    expect(fx.step.decideSubmission(`${claimed.ref}/2`, "dismiss")).toContain("Dismissed");
    fx.tellReviewer("Then the lexer.");
    const next = fx.reviews.steering.claim(fx.review(), { ...to, request: fx.review().current.requestId }, String);
    expect(next).toMatchObject({ words: ["Then the lexer."] });
  });

  test("a reviewer's attempt goes uncertain when another prompt starts first, or its launch is replaced, leaving the session's alone", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.reviewerEnds("r1");
    fx.tellReviewer("One.");
    const review = fx.review();
    const to = { launchId: LAUNCH, session: CONVERSATION, request: review.current.requestId };
    const claimed = fx.reviews.steering.claim(review, to, (ref) => `carries ${ref}`);
    if (typeof claimed !== "object") throw new Error("nothing was claimed");
    fx.reviews.steering.received(claimed.ref, { receipt: "queued" });
    acceptTell(fx.record, fx.target, "For the session.");
    Bun.sleepSync(2);
    fx.reviewerTurn("r2", "The person typed this.");
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain", decisionRef: claimed.ref });

    // The pane closes and the round is retried in a new launch: the old one's attempts are lost, the session's are not.
    fx.reviews.lifecycle.releaseLaunch({ boundary: BOUNDARY, reviewNumber: 1, launchId: LAUNCH, problem: "closed" });
    fx.reviews.lifecycle.retirePane({ boundary: BOUNDARY, reviewNumber: 1, launchId: LAUNCH });
    const [lost, session] = fx.tells();
    expect(lost).toMatchObject({ state: "uncertain", decisionRef: claimed.ref });
    expect(session).toMatchObject({ state: "waiting" });
    expect(fx.step.decideSubmission(claimed.ref, "resend")).toContain("Authorized");
    expect(fx.reviews.steering.waiting(fx.review())).toBe(true);
  });
});

describe("completion with tells for two recipients", () => {
  test("with clean review evidence, only the session's tell refuses its delivery, and either holds the step open", () => {
    using fx = reviewedStep();
    expect(fx.accept("clean")).toMatchObject({ review: expect.anything() });
    fx.closeClean();
    expect(fx.step.checkEvidence(fx.target.occurrence)).toMatchObject({ token: expect.anything() });
    const by = { session: fx.target.session, occurrence: fx.target.occurrence, launch: fx.target.launch };

    acceptTell(fx.record, fx.target, "One more test.");
    expect(fx.step.deliver(by)).toMatchObject({ refused: expect.stringContaining("have not reached this session") });
    expect(fx.step.answer("done")).toEqual({ deferred: true });
  });

  test("an open round's tell defers an affirmative answer by itself, and the step concludes once it settles and the round is clean", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.tellReviewer("Check the empty case.");
    const by = { session: fx.target.session, occurrence: fx.target.occurrence, launch: fx.target.launch };
    expect(fx.step.answer("done")).toEqual({ deferred: true });
    expect(fx.step.deliver(by)).toMatchObject({ problem: expect.stringContaining("has no accepted result") });
    expect(fx.record.step(STEP)?.status).toBe("open");

    const passed = fx.reviewerHook([], { turn: "r1" });
    fx.reviewerHook([{ event: "acknowledgement", ref: midTurnRef(passed?.message)!, turn: "r1" }]);
    fx.reviewerEnds("r1");
    expect(fx.accept("clean")).toMatchObject({ review: expect.anything() });
    fx.closeClean();
    expect(fx.step.answer("done")).toEqual({ deferred: false });
    expect(fx.record.progress(STEP).track({ sessionRunning: true })).toMatchObject({ do: "conclude" });
  });

  test("a tell for the reviewer accepted while an answer checks the evidence asks for a fresh answer", async () => {
    using fx = reviewedStep();
    expect(fx.accept("findings")).toMatchObject({ review: expect.anything() });
    rmSync(join(fx.demo.folder, "checked"));
    const module = (path: string) => JSON.stringify(join(import.meta.dir, path));
    const script = `
      const { existsSync, writeFileSync } = await import("node:fs");
      const { TaskRecord } = await import(${module("../record.ts")});
      const { loadSettings } = await import(${module("../settings.ts")});
      const { taskSteps } = await import(${module("../step-progress/index.ts")});
      const [folder, configDir] = process.argv.slice(1);
      while (!existsSync(folder + "/checking")) Bun.sleepSync(5);
      const step = taskSteps(TaskRecord.open(folder), { task: "demo", settings: loadSettings(configDir) }).step(${JSON.stringify(STEP)});
      step.acceptReviewerTell(step.resolveReviewerRoute(${JSON.stringify(BOUNDARY)}), "Between rounds.");
      writeFileSync(folder + "/checked", "");
    `;
    const racer = Bun.spawn([process.execPath, "-e", script, fx.demo.folder, fx.demo.configDir], { stderr: "inherit" });
    expect(fx.step.answer("done")).toEqual({ deferred: true });
    expect(await racer.exited).toBe(0);
  });
});

describe("both recipients at once", () => {
  test("the session takes its tell while the reviewer's waits, and the step hands off once the reviewer's is settled in a clean round", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.reviewerEnds("r1");
    fx.tellReviewer("Check the migration.");
    acceptTell(fx.record, fx.target, "Add the changelog line.");
    const toSession = sessionHook(fx.demo.folder, fx.target, "t1");
    expect(sessionAck(fx.record, fx.target, midTurnRef(toSession?.message)!)).toContain("Acknowledged");
    expect(fx.tells().map(({ state }) => state)).toEqual(["waiting", "ack received"]);
    expect(fx.step.answer("done")).toEqual({ deferred: true });

    const review = fx.review();
    const to = { launchId: LAUNCH, session: CONVERSATION, request: review.current.requestId };
    const claimed = fx.reviews.steering.claim(review, to, (ref) => `Read it. It carries tell attempt ${ref}.`);
    if (typeof claimed !== "object") throw new Error("nothing was claimed");
    fx.reviews.steering.received(claimed.ref, { receipt: "queued" });
    fx.reviewerHook([{ event: "prompt", turn: "r2", ref: claimed.ref, digest: digest(claimed.line) }]);
    fx.reviewerEnds("r2");
    expect(fx.accept("clean")).toMatchObject({ review: expect.anything() });
    fx.closeClean();
    expect(fx.tells().map(({ state }) => state)).toEqual(["turn ended", "ack received"]);
    const by = { session: fx.target.session, occurrence: fx.target.occurrence, launch: fx.target.launch };
    expect(fx.step.deliver(by)).toMatchObject({ pending: true });
  });
});

describe("a tell and a verdict racing for the same round", () => {
  test("a clean verdict accepted first refuses the late tell", () => {
    using fx = reviewedStep();
    fx.accept("clean");
    expect(() => fx.tellReviewer("Too late.")).toThrow("already clean");
  });

  test("a tell accepted first revises the request, so neither the old answer nor one that predates the claim finishes the round", () => {
    using fx = reviewedStep();
    const told = fx.review().current.requestId;
    fx.tellReviewer("Reconsider the bound.");
    expect(fx.accept("clean", told)).toMatchObject({ refused: expect.stringContaining("revised"), revised: true });
    const revised = fx.review().current.requestId;
    expect(fx.accept("clean")).toMatchObject({ refused: expect.stringContaining("steered"), revised: true });
    expect(fx.review().current.requestId).not.toBe(revised);
    expect(fx.review().current.accepted).toBeUndefined();
  });

  test("after a findings verdict, tells wait in order for the next round's prompt and revise nothing", () => {
    using fx = reviewedStep();
    fx.accept("findings");
    const accepted = fx.review().current.requestId;
    fx.tellReviewer("First.");
    fx.tellReviewer("Second.");
    expect(fx.review().current.requestId).toBe(accepted);
    const to = (review: Review) => ({ launchId: LAUNCH, session: CONVERSATION, request: review.current.requestId });
    expect(fx.reviews.steering.claim(fx.review(), to(fx.review()), String)).toBeUndefined();

    fx.request(2);
    fx.startReviewer();
    const claimed = fx.reviews.steering.claim(fx.review(), to(fx.review()), (ref) => `round 2, ${ref}`);
    expect(claimed).toMatchObject({ words: ["First.", "Second."] });
  });
});

describe("a busy reviewer's tell whose turn ends before its acknowledgement", () => {
  /** Review 1's reviewer, busy in turn r1, gets the person's tell after a tool call, and the person interrupts r1 before it acknowledges. */
  function interruptedTell() {
    const fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.tellReviewer("Say what range(0, 0) returns.");
    const ref = midTurnRef(fx.reviewerHook([], { turn: "r1" })?.message)!;
    Bun.sleepSync(2);
    fx.reviewerHook([{ event: "interrupt", turn: "r1" }]);
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain", decisionRef: ref });
    return { fx, ref };
  }

  /** The reviewer's next turn, as the driver's prompt to answer the round again starts it. */
  const answersAgain = (fx: ReturnType<typeof reviewedStep>, turn: string) => {
    Bun.sleepSync(2);
    fx.reviewerTurn(turn, "Answer this round again.");
  };

  test("holds the answer written after the interrupt for the person's decision without revising again, and a dismissal accepts it", () => {
    const { fx, ref } = interruptedTell();
    using _fx = fx;
    const request = fx.review().current.requestId;
    answersAgain(fx, "r2");
    Bun.sleepSync(2);
    fx.submit("r2", "clean");
    fx.reviewerEnds("r2");

    for (const _pass of [1, 2, 3])
      expect(fx.accept("clean")).toMatchObject({
        refused: expect.stringContaining(`resend or dismiss tell attempt ${ref}`),
        held: true,
      });
    expect(fx.review().current).toMatchObject({ requestId: request, awaitingDecision: ref });
    expect(fx.step.facts().reviews).toEqual([
      expect.objectContaining({ state: "awaiting decision", decisionRef: ref }),
    ]);
    expect(awaitRound(fx.review())).toEqual({ waiting: expect.stringContaining(`tell attempt ${ref}`) });

    expect(fx.step.decideSubmission(ref, "dismiss")).toContain("Dismissed");
    expect(fx.accept("clean")).toMatchObject({ review: expect.anything() });
    expect(fx.review().current).toMatchObject({ requestId: request, accepted: { verdict: "clean" } });
    expect(fx.review().current.awaitingDecision).toBeUndefined();
  });

  test("asks again once for an answer from the turn the tell was passed into, then holds, and a resend asks again", () => {
    using fx = reviewedStep();
    fx.reviewerTurn("r1");
    fx.tellReviewer("Say what range(0, 0) returns.");
    const ref = midTurnRef(fx.reviewerHook([], { turn: "r1" })?.message)!;
    Bun.sleepSync(2);
    fx.submit("r1", "clean");
    fx.reviewerEnds("r1");
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain", decisionRef: ref });

    expect(fx.accept("clean")).toMatchObject({ revised: true });
    const revised = fx.review().current.requestId;
    answersAgain(fx, "r2");
    Bun.sleepSync(2);
    fx.submit("r2", "findings");
    fx.reviewerEnds("r2");
    expect(fx.accept("findings")).toMatchObject({ held: true });
    expect(fx.accept("findings")).toMatchObject({ held: true });
    expect(fx.review().current.requestId).toBe(revised);

    expect(fx.step.decideSubmission(ref, "resend")).toContain("Authorized");
    expect(fx.accept("findings")).toMatchObject({ revised: true });
    expect(fx.review().current.requestId).not.toBe(revised);
    expect(fx.review().current.awaitingDecision).toBeUndefined();
    const to = { launchId: LAUNCH, session: CONVERSATION, request: fx.review().current.requestId };
    expect(fx.reviews.steering.claim(fx.review(), to, String)).toMatchObject({
      words: ["Say what range(0, 0) returns."],
    });
  });

  test("an acknowledgement the reviewer writes in a later turn settles the receipt, and an answer after it finishes the round", () => {
    const { fx, ref } = interruptedTell();
    using _fx = fx;
    const request = fx.review().current.requestId;
    answersAgain(fx, "r2");
    fx.reviewerHook([{ event: "acknowledgement", ref, turn: "r2" }]);
    expect(fx.tells()[0]).toMatchObject({
      state: "ack received",
      turn: "r2",
      acknowledgedAt: expect.any(String),
      decisionRef: undefined,
      problem: undefined,
    });
    expect(() => fx.step.decideSubmission(ref, "dismiss")).toThrow("no outstanding decision");

    Bun.sleepSync(2);
    fx.submit("r2", "clean");
    fx.reviewerEnds("r2");
    expect(fx.tells()[0]).toMatchObject({ state: "turn ended" });
    expect(fx.accept("clean")).toMatchObject({ review: expect.anything() });
    expect(fx.review().current).toMatchObject({ requestId: request, accepted: { verdict: "clean" } });
  });

  test("an answer the reviewer wrote before its later acknowledgement does not finish the round", () => {
    const { fx, ref } = interruptedTell();
    using _fx = fx;
    const request = fx.review().current.requestId;
    answersAgain(fx, "r2");
    fx.submit("r2", "clean");
    fx.reviewerHook([{ event: "acknowledgement", ref, turn: "r2" }]);
    fx.reviewerEnds("r2");
    expect(fx.accept("clean")).toMatchObject({ refused: expect.stringContaining("steered"), revised: true });
    expect(fx.review().current.requestId).not.toBe(request);
  });

  test("a kept answer rewritten after the later acknowledgement in a turn then interrupted does not finish the round", () => {
    const { fx, ref } = interruptedTell();
    using _fx = fx;
    const request = fx.review().current.requestId;
    answersAgain(fx, "r2");
    Bun.sleepSync(2);
    fx.submit("r2", "clean");
    fx.reviewerEnds("r2");
    expect(fx.accept("clean")).toMatchObject({ held: true });

    answersAgain(fx, "r3");
    fx.reviewerHook([{ event: "acknowledgement", ref, turn: "r3" }]);
    Bun.sleepSync(2);
    fx.submit("r3", "clean");
    fx.reviewerHook([{ event: "interrupt", turn: "r3" }]);
    expect(fx.accept("clean")).toMatchObject({ refused: expect.stringContaining("steered"), revised: true });
    expect(fx.review().current.requestId).not.toBe(request);
    expect(fx.review().current.accepted).toBeUndefined();
  });

  test("an acknowledgement for another attempt, or from another launch of the conversation, leaves the decision to the person", () => {
    const { fx, ref } = interruptedTell();
    using _fx = fx;
    answersAgain(fx, "r2");
    fx.reviewerHook([{ event: "acknowledgement", ref: "0123abcd", turn: "r2" }]);
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain", decisionRef: ref });

    // The round is retried in a new pane that resumes the same conversation.
    const launch = { boundary: BOUNDARY, reviewNumber: 1, launchId: LAUNCH };
    fx.reviews.lifecycle.releaseLaunch({ ...launch, problem: "closed", conversation: CONVERSATION });
    fx.reviews.lifecycle.retirePane(launch);
    const current = fx.review().current;
    const other = { ...launch, launchId: "L2" };
    expect(
      fx.reviews.lifecycle.claimLaunch({ ...other, ...current, owner: process.pid, mode: "native" }),
    ).toMatchObject({ review: expect.anything() });
    fx.reviews.lifecycle.recordProcess(other, { pane: "block:other", conversation: CONVERSATION });
    const fromOther = { launch: "L2", session: CONVERSATION, turn: "r3" };
    fx.reviewerHook([{ ...fromOther, event: "prompt", digest: digest("Read the round.") }]);
    fx.reviewerHook([{ ...fromOther, event: "acknowledgement", ref }]);
    expect(fx.tells()[0]).toMatchObject({ state: "uncertain", decisionRef: ref });
    expect(fx.tells()[0]).not.toHaveProperty("acknowledgedAt");
  });
});
