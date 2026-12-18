// A task whose steps run real evidence checks, for tests of the step progress
// module through its entrance.

import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewerObservation } from "../../plugin/skills/review-loop/scripts/contracts";
import { publishFindings, stageFindings } from "../../plugin/skills/review-loop/scripts/findings";
import { digest } from "../../plugin/skills/review-loop/scripts/findings-format";
import { TaskRecord } from "../record";
import { loadSettings } from "../settings";
import { type LiveTellTarget, logObservation, logReviewObservations, type ReviewerReport } from "../step-progress";

type ReviewerTurnHook = NonNullable<ReviewerReport["point"]>;

import { answer } from "./fakes/review-answers";
import { type RecordWithSteps, withSteps } from "./run-support";
import { finishedOutline, git, tempDir } from "./support";

const WORKFLOW = [
  "defaults: { workflow: two }",
  "workflows:",
  "  two: { description: A test workflow., steps: [research, tdd, implement-outline] }",
  "  one: { description: A shorter workflow., steps: [tdd] }",
  "",
].join("\n");

/**
 * A check that marks its start and passes once `checked` appears, or fails
 * once `failed` does, so another process can act in between.
 */
const MARKED_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  "touch checking",
  "for i in $(seq 1 400); do test -f checked && exit 0; test -f failed && exit 1; sleep 0.025; done",
  "exit 1",
];
const REVISION_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  'test -f revision || { echo "revision is missing" >&2; exit 1; }',
];

const indent = (lines: string[]) => lines.join("\n        ");

/**
 * A task "demo" in a fresh folder whose research step's check waits at a
 * marker and whose tdd step's check wants a revision file, with both
 * documents written. Its implementation runs in the clean checkout, with
 * its outline done, and a marked one's check waits at the marker too.
 */
export function task({ markedImplementation = false } = {}) {
  const dir = tempDir();
  const folder = join(dir.path, "task");
  const configDir = join(dir.path, "config");
  mkdirSync(folder);
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, "config.yaml"),
    [
      `${WORKFLOW}steps:`,
      `  research:\n    check: |\n        ${indent(MARKED_CHECK)}`,
      `  tdd:\n    check: |\n        ${indent(REVISION_CHECK)}`,
      `  implement-outline:\n    in: checkout${markedImplementation ? `\n    check: |\n        ${indent(MARKED_CHECK)}` : ""}`,
      "",
    ].join("\n"),
  );
  writeFileSync(join(folder, "02-research-demo.md"), "# Research\n");
  writeFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
  finishedOutline(folder);
  // The implementation runs in a clean checkout, beside the task's files.
  git(dir.path, "init", "-q");
  writeFileSync(join(dir.path, ".git", "info", "exclude"), "/task/\n/config/\n");
  const settings = loadSettings(configDir);
  TaskRecord.create(folder, { workflow: "two", profile: "claude", checkout: dir.path }, settings);
  /** Another instance of the task's record, as a second process opens it. */
  const open = (): RecordWithSteps => withSteps(TaskRecord.open(folder)!, settings);
  return { folder, configDir, open, [Symbol.dispose]: () => dir[Symbol.dispose]() };
}

export const PANE = "block:runner";

/** `name` opened by a supervised runner in PANE, in a codex session "thread", with the target of its launch "a". */
export function supervisedStep(record: RecordWithSteps, name: string): LiveTellTarget {
  const { since } = record.takeRunner(PANE, () => null);
  record.openStep(name, { harness: "codex", id: "thread" }, { pane: PANE });
  return { step: name, occurrence: record.step(name)!.occurrence!, session: "thread", pane: PANE, since, launch: "a" };
}

/** Finishes `name` as a manual run does, through its evidence check, whose evidence the test has put in place. */
export function finish(record: RecordWithSteps, name: string) {
  const step = record.progress(name);
  const checked = step.checkEvidence(record.step(name)?.occurrence);
  if ("problem" in checked) throw new Error(checked.problem);
  expect(step.finish(checked.token)).toBe(true);
}

export function acceptTell(record: RecordWithSteps, target: LiveTellTarget, words: string) {
  const step = record.progress(target.step);
  const route = step.resolveTellRoute();
  if (route.via !== "live") throw new Error(`${target.step} would resume`);
  return step.acceptTell(route.token, words, target);
}

export function claimSubmission(record: RecordWithSteps, target: LiveTellTarget) {
  const step = record.progress(target.step);
  return step.claimSubmission(step.resolveTellRoute().token, target);
}

export const REVIEWED_STEP = "implement-outline";
const STEP = REVIEWED_STEP;
export const BOUNDARY = "implementation";
export const LAUNCH = "L1";
export const CONVERSATION = "rc";
const REVIEWER_PANE = "block:reviewer";
export const CAPACITY = { unit: "utf8", limit: 5000 } as const;

/**
 * The implementation step open under a supervised runner, its session busy
 * in turn "t1", with review 1 of `implementation` at round 1 and its native
 * reviewer started in a pane. The evidence check passes but for the review.
 */
export function reviewedStep() {
  const demo = task({ markedImplementation: true });
  writeFileSync(join(demo.folder, "checked"), "");
  const record = demo.open();
  const target = supervisedStep(record, STEP);
  const { occurrence, session, launch } = target;
  logObservation(demo.folder, STEP, { event: "launch", prompted: true, pane: PANE, occurrence, launch, session });
  logObservation(demo.folder, STEP, { event: "prompt", by: "harness", session, turn: "t1", occurrence, launch });
  const step = record.progress(STEP);
  const reviews = step.reviews(occurrence);
  mkdirSync(join(demo.folder, "reviews"));
  const prompt = join(demo.folder, "reviews", "01-review-prompt-implementation.md");
  writeFileSync(prompt, "# Review\n");
  const ref = { boundary: BOUNDARY, reviewNumber: 1, launchId: LAUNCH };
  const review = () => reviews.read(BOUNDARY)!;
  const request = (round: number) =>
    reviews.lifecycle.requestRound({
      reviewNumber: 1,
      boundary: BOUNDARY,
      prompt,
      round,
      requestId: crypto.randomUUID(),
      reviewer: { harness: "codex" },
      explicit: {},
      base: { commit: "base" },
    });
  const startReviewer = () => {
    const current = review().current;
    const claimed = reviews.lifecycle.claimLaunch({ ...ref, ...current, owner: process.pid, mode: "native" });
    expect(claimed).toMatchObject({ review: expect.anything() });
    reviews.lifecycle.recordProcess(ref, {
      pane: REVIEWER_PANE,
      conversation: CONVERSATION,
      request: current.requestId,
    });
  };
  request(1);
  startReviewer();

  /** What the reviewer's own hooks report, with `point` where its busy turn can take tells. */
  const reviewerHook = (observations: Partial<ReviewerObservation>[], point?: Partial<ReviewerTurnHook>) => {
    // A later hook must be distinguishable from the claim it follows at millisecond precision.
    if (observations.length) Bun.sleepSync(2);
    return logReviewObservations(record, STEP, {
      observations: observations.map((each) => ({
        launch: LAUNCH,
        session: CONVERSATION,
        ...each,
      })) as ReviewerObservation[],
      ...(point && {
        point: {
          hook: "tool",
          session: CONVERSATION,
          launch: LAUNCH,
          writable: "/private/review",
          capacity: CAPACITY,
          ...point,
        } as ReviewerTurnHook,
      }),
    });
  };
  const reviewerTurn = (turn: string, text = "Read the round.") =>
    reviewerHook([{ event: "prompt", turn, digest: digest(text) }]);
  const reviewerEnds = (turn: string) => reviewerHook([{ event: "turn-end", turn, background: 0 }]);
  const tellReviewer = (words: string) => step.acceptReviewerTell(step.resolveReviewerRoute(BOUNDARY), words);
  /** The reviewer's own write, in `turn`, of a `verdict` answer to the round's current request, as its hook reports it. */
  const submit = (turn: string, verdict: "clean" | "findings") =>
    reviewerHook([
      { event: "submission", turn, request: review().current.requestId, sha256: digest(answer({ verdict })) },
    ]);

  /** Stages the reviewer's answer for the round's current request and asks the lifecycle to accept it. */
  const accept = (verdict: "clean" | "findings", requestId = review().current.requestId) => {
    const current = { ...review(), current: { ...review().current, requestId } };
    const staged = stageFindings(current, answer({ verdict }));
    if ("problem" in staged) throw new Error(staged.problem);
    return reviews.lifecycle.acceptRound({
      boundary: BOUNDARY,
      launchId: LAUNCH,
      conversation: CONVERSATION,
      ...staged,
    });
  };
  /** Publishes the accepted clean round and closes its reviewer's pane, as the driver does. */
  const closeClean = () => {
    const accepted = review().current.accepted!;
    expect(publishFindings(review(), accepted)).toMatchObject({ verdict: "clean" });
    reviews.lifecycle.retirePane(ref);
  };
  /** The step's tells as status states them, once the logs are folded in. */
  const tells = () => {
    record.progress(STEP).track({ sessionRunning: true });
    return step.facts().tells;
  };
  return {
    demo,
    record,
    target,
    step,
    reviews,
    review,
    request,
    startReviewer,
    reviewerHook,
    reviewerTurn,
    reviewerEnds,
    tellReviewer,
    submit,
    accept,
    closeClean,
    tells,
    [Symbol.dispose]: () => demo[Symbol.dispose](),
  };
}
