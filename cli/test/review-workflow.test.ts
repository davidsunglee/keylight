// Workflow reviews: a manual implementation session asks the installed
// review-loop skill for rounds, Keylight keeps each review in the step's
// progress, and the step concludes only once every review it started is
// clean. Reviewer launches answer from the fake reviewer's plan.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lendSnapshot, TaskRecord } from "../record";
import { reviewDriver } from "../review";
import { loadSettings } from "../settings";
import { taskSteps } from "../step-progress";
import type { StoredProgress } from "../step-progress/stored";
import type { Launch, Move } from "./fakes/harness";
import type { ReviewerLaunch } from "./fakes/reviewer";
import {
  askForRound,
  commit,
  openImplementation,
  PROMPT,
  REVIEW_SKILL,
  reviewScenario,
  STEP,
  writePrompt,
} from "./review-scenario";
import { done, readRecord, statusFacts, valueAfter, writeRecord } from "./run-support";
import {
  appendEvent,
  atTerminal,
  eventually,
  fakeRex,
  finishedOutline,
  git,
  keylight,
  pipedStdin,
  scopedEnv,
  spawnKeylight,
} from "./support";

const DONE = { exit: 0 } satisfies Move;

/** The step's reviews as its progress stores them. */
function storedReviews(repo: Parameters<typeof readRecord>[0]) {
  return lendSnapshot<StoredProgress>(readRecord(repo)).reviews?.[STEP] ?? {};
}

describe.serial("a manual implementation with a workflow review", () => {
  test("reviews, remediates and re-reviews through the installed skill, then concludes on the clean round", async () => {
    using fx = reviewScenario();
    fx.harness.review({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    fx.harness.plan({
      [STEP]: [
        {
          session: [
            { run: commit("feature.txt", "first", "add the feature") },
            { run: writePrompt(PROMPT) },
            { run: askForRound(PROMPT, "implementation", 1) },
            { run: commit("feature.txt", "fixed", "fix the finding") },
            { run: askForRound(PROMPT, "implementation", 2) },
            DONE,
          ],
        },
      ],
    });
    using _terminal = atTerminal([""]);

    const result = await keylight("task", "run");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const rounds = fx.harness.runs().filter((run) => run.command.includes("review.ts"));
    expect(rounds.map((run) => [run.code, run.stdout.trim().split("/").slice(-2).join("/")])).toEqual([
      [0, "round-01/findings.json"],
      [0, "round-02/findings.json"],
    ]);
    const [reviewer] = fx.harness.reviewerLaunches() as [ReviewerLaunch];
    expect(reviewer.program).toBe("codex");
    expect(reviewer.argv.join(" ")).toContain("gpt-6.1-sol");
    for (const key of Object.keys(reviewer.env)) expect(key).not.toMatch(/^(KEYLIGHT_|REX_)/);
    expect(storedReviews(fx.repo).implementation?.current.round).toBe(2);
    expect(readRecord(fx.repo).step(STEP)?.status).toBe("done");
  });

  test("a session that leaves findings unremediated does not conclude its step", async () => {
    using fx = reviewScenario();
    fx.harness.review({ codex: [{ verdict: "findings" }] });
    fx.harness.plan({
      [STEP]: [
        {
          session: [
            { run: commit("feature.txt", "first", "add the feature") },
            { run: writePrompt(PROMPT) },
            { run: askForRound(PROMPT, "implementation", 1) },
            DONE,
          ],
        },
      ],
    });
    using _terminal = atTerminal([""]);

    const result = await keylight("task", "run");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("review 1 of implementation has findings to remediate from round 1");
    expect(readRecord(fx.repo).step(STEP)?.status).not.toBe("done");
  });

  test("the session's launch alone carries the review context, and a check never inherits it", async () => {
    using fx = reviewScenario(`steps:\n  ${STEP}:\n    check: test -z "$KEYLIGHT_REVIEW_CONTEXT"\n`);
    fx.harness.plan({ [STEP]: [{ session: [DONE] }] });
    using _terminal = atTerminal([""]);

    expect(await keylight("task", "run")).toMatchObject({ code: 0 });
    const launch = fx.harness.launches().find((each) => each.env.KEYLIGHT_STEP === STEP) as Launch;
    expect(JSON.parse(launch.env.KEYLIGHT_REVIEW_CONTEXT!)).toEqual({
      occurrence: readRecord(fx.repo).step(STEP)?.occurrence ?? expect.any(String),
    });
  });

  test.each([
    ["kl:implement-outline", true],
    ["kl:implement-decisions", true],
    ["kl:review-loop", false],
  ])("a step running %s gets a review context: %p", async (skill, reviews) => {
    using fx = reviewScenario(`steps:\n  ${STEP}:\n    skill: ${skill}\n`);
    fx.harness.plan({ [STEP]: [{ session: [DONE] }] });
    using _terminal = atTerminal([""]);

    await keylight("task", "run");
    const launch = fx.harness.launches().find((each) => each.env.KEYLIGHT_STEP === STEP) as Launch;
    expect(Object.hasOwn(launch.env, "KEYLIGHT_REVIEW_CONTEXT")).toBe(reviews);
  });

  test("an installed skill newer than Keylight is told to update both, and never falls back to its own store", async () => {
    using fx = reviewScenario();
    const stub = join(fx.repo.outside, "old-keylight");
    mkdirSync(stub, { recursive: true });
    writeFileSync(
      join(stub, "keylight"),
      `#!/bin/sh\necho 'keylight: unknown command "keylight step review".' >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    fx.harness.plan({
      [STEP]: [{ session: [{ run: `PATH=${stub}:$PATH ${askForRound(PROMPT, "implementation", 1)}` }, DONE] }],
    });
    using _terminal = atTerminal([""]);

    await keylight("task", "run");
    const [run] = fx.harness.runs();
    expect(run?.code).toBe(1);
    expect(run?.stderr).toContain("Update Keylight and refresh the installed plugin");
    expect(fx.harness.reviewerLaunches()).toEqual([]);
  });
});

describe.serial("an implementation's planned reviews", () => {
  /** Commits a change in the checkout, returning the commit it was made on. */
  const change = (fx: { repo: { checkout: string } }, text: string) => {
    const before = git(fx.repo.checkout, "rev-parse", "HEAD");
    Bun.spawnSync(["sh", "-c", commit("feature.txt", text, text)], { cwd: fx.repo.checkout });
    return before;
  };

  test("a direct implementation needs its whole implementation reviewed, whatever its step is named", async () => {
    using fx = openImplementation(`steps:\n  ${STEP}:\n    skill: kl:implement-decisions\n`);
    fx.harness.review({ codex: [{ verdict: "clean" }] });
    expect(fx.evidence()).toBe("the implementation has no review; review it as boundary implementation");

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
  });

  test("an outline implementation needs a clean review of each phase whose Review says Yes", async () => {
    using fx = openImplementation();
    finishedOutline(fx.folder, 2, [2]);
    fx.harness.review({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    expect(fx.evidence()).toBe("phase 2 has no review, which its Review section asks for");

    const prompt = fx.prompt("01-review-prompt-phase-2.md");
    expect(await fx.reviewRound("phase-2", prompt, 1)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("review 1 of phase-2 has findings to remediate from round 1");
    change(fx, "fixed");
    expect(await fx.reviewRound("phase-2", prompt, 2)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
  });

  test("a phase whose Review says neither Yes nor No holds the step back by its number", () => {
    using fx = openImplementation();
    const outline = join(fx.folder, "04-structure-outline-demo.md");
    writeFileSync(outline, "## ✅ Phase 1: a\n\n#### Review\n\nNo.\n\n## ✅ Phase 2: b\n\n### Validation\n");
    expect(fx.evidence()).toBe("phase 2 has no Review section saying Yes or No");
    writeFileSync(outline, "## ✅ Phase 1: a\n\n#### Review\n\nMaybe later.\n");
    expect(fx.evidence()).toBe("phase 1's Review does not start with a single Yes or No");
    writeFileSync(outline, "## ✅ Phase 1: a\n\n#### Review\n\nNo.\n\n## Phase 2: b\n\n#### Review\n\nNo.\n");
    expect(fx.evidence()).toBe("1 of 2 phases are marked done in 04-structure-outline-demo.md");
  });

  test("a phase check on a step that implements nothing counts its phases alone", () => {
    using fx = openImplementation(`steps:\n  ${STEP}:\n    skill: kl:review-loop\n`);
    finishedOutline(fx.folder, 1, [1]);
    writeFileSync(join(fx.repo.checkout, "scratch.txt"), "uncommitted\n");
    expect(fx.evidence()).toBe("clean");
  });

  test("uncommitted changes in the task worktree hold an implementation back, even untracked ones Git hides", () => {
    using fx = openImplementation();
    git(fx.repo.checkout, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(fx.repo.checkout, "scratch.txt"), "uncommitted\n");
    expect(fx.evidence()).toBe(`${fx.repo.checkout} has uncommitted changes`);
  });

  test("each manual fix of a phase starts a newer review of its boundary, which the step then needs", async () => {
    using fx = openImplementation();
    finishedOutline(fx.folder, 1, [1]);
    fx.harness.review({
      codex: [{ verdict: "clean" }, { verdict: "clean" }, { verdict: "findings" }, { verdict: "clean" }],
    });
    expect(await fx.reviewRound("phase-1", fx.prompt("01-review-prompt-phase-1.md"), 1)).toMatchObject({ code: 0 });

    const first = fx.prompt("02-review-prompt-phase-1-fix.md", change(fx, "first fix"));
    expect(await fx.reviewRound("phase-1-fix", first, 1)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");

    const second = fx.prompt("03-review-prompt-phase-1-fix.md", change(fx, "second fix"));
    expect(await fx.reviewRound("phase-1-fix", second, 1)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("review 3 of phase-1-fix has findings to remediate from round 1");
    change(fx, "remediated");
    expect(await fx.reviewRound("phase-1-fix", second, 2)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
    expect(Object.keys(storedReviews(fx.repo)).sort()).toEqual(["phase-1", "phase-1-fix"]);
  });

  test("a direct task finished with the former review step stays finished, and an unfinished one goes on to its pull request", async () => {
    using fx = reviewScenario();
    writeRecord(fx.repo, done("grill", "worktree", "implement-decisions", "review", "pr"), { workflow: "direct" });
    expect((await statusFacts()).needs).toBe("demo: the direct workflow is finished.");

    writeRecord(
      fx.repo,
      { ...done("grill", "worktree", "implement-decisions"), review: { status: "open" } },
      {
        workflow: "direct",
      },
    );
    const unfinished = await statusFacts();
    expect(unfinished.steps.map(({ step, status }: { step: string; status: string }) => [step, status])).toEqual([
      ["grill", "done"],
      ["worktree", "done"],
      ["implement-decisions", "done"],
      ["pr", "not started"],
    ]);
  });
});

describe.serial("keylight step review", () => {
  test("keeps the review in the step's progress, which then needs its clean result", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const prompt = fx.prompt();

    const first = await fx.round(prompt, 1);
    expect(first).toMatchObject({ code: 0 });
    expect(first.stdout.trim()).toEndWith("round-01/findings.json");
    expect(fx.evidence()).toContain("review 1 of implementation has findings to remediate from round 1");
    // No prompt reaches a headless reviewer between its rounds' launches.
    expect((await keylight("step", "tell", "--reviewer", "implementation", "--", STEP, "And this.")).stderr).toContain(
      "runs its reviewer outside Rex",
    );

    expect(await fx.round(prompt, 2)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
    expect(storedReviews(fx.repo).implementation).toMatchObject({
      reviewNumber: 1,
      reviewer: { harness: "codex", model: "gpt-6.1-sol", effort: "high" },
      current: { round: 2, accepted: { verdict: "clean" } },
    });
  });

  test("a review reserved before its reviewer answers already holds the step back", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ exit: 1, stderr: "boom" }] });

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 1 });
    expect(fx.evidence()).toContain("review 1 of implementation has no accepted result for round 1");
  });

  test("a published file changed after acceptance stops counting as evidence", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ verdict: "clean" }] });

    const published = (await fx.round(fx.prompt(), 1)).stdout.trim();
    writeFileSync(published, '{"verdict":"clean","findings":[]}\n');
    expect(fx.evidence()).toContain("the published findings of review 1 of implementation differ");
  });

  test("a profile's reviewer on another harness keeps none of the inherited model, and explicit choices replace it", async () => {
    using fx = openImplementation("profiles:\n  claude:\n    reviewer: { harness: claude, model: sonnet }\n");
    fx.harness.review({ codex: [{ verdict: "clean" }], claude: [{ verdict: "clean" }] });

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });
    const [claude] = fx.harness.reviewerLaunches() as [ReviewerLaunch];
    expect(claude.program).toBe("claude");
    expect(valueAfter(claude as Launch, "--model")).toBe("sonnet");
    expect(valueAfter(claude as Launch, "--effort")).toBe("high");

    expect(
      await fx.round(fx.prompt("02-review-prompt-implementation.md"), 1, "--harness", "codex", "--effort", "low"),
    ).toMatchObject({ code: 0 });
    expect(storedReviews(fx.repo).implementation?.reviewer).toEqual({ harness: "codex", effort: "low" });
  });

  test("a step's own reviewer outranks the profile's", async () => {
    using fx = openImplementation(
      `profiles:\n  claude:\n    steps:\n      ${STEP}:\n        reviewer: { model: gpt-6.1-terra }\n`,
    );
    fx.harness.review({ codex: [{ verdict: "clean" }] });

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });
    expect(storedReviews(fx.repo).implementation?.reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.1-terra",
      effort: "high",
    });
  });

  test("a profile that names no reviewer harness takes the standalone reviewer", async () => {
    using fx = openImplementation("profiles:\n  mine: { harness: claude }\n", "mine");
    fx.harness.review({ codex: [{ verdict: "clean" }] });

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });
    expect(storedReviews(fx.repo).implementation?.reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "high",
    });
  });

  test("a second request for a running round waits for it, and reports a launch that ends without a result", async () => {
    using fx = openImplementation();
    const cues = join(process.env.FAKE_HARNESS_DIR!, "reviewer", "cues");
    fx.harness.review({
      codex: [
        { verdict: "clean", awaitCue: "first" },
        { exit: 1, awaitCue: "second" },
      ],
    });
    const prompt = fx.prompt();
    const waitForReviewers = async (count: number) => {
      while (fx.harness.reviewerLaunches().filter((launch) => launch.argv.includes("--output-schema")).length < count)
        await Bun.sleep(20);
    };

    const running = spawnKeylight([
      "step",
      "review",
      "--boundary",
      "implementation",
      "--prompt",
      prompt,
      "--round",
      "1",
    ]);
    await waitForReviewers(1);
    const joined = fx.round(prompt, 1);
    await Bun.sleep(1500);
    mkdirSync(cues, { recursive: true });
    writeFileSync(join(cues, "first"), "");
    const [mine, theirs] = await Promise.all([joined, running]);
    expect(theirs.code).toBe(0);
    expect(mine).toMatchObject({ code: 0, stdout: theirs.stdout });
    expect(mine.stderr).toContain("Waiting for it to finish.");

    const prompt2 = fx.prompt("02-review-prompt-implementation.md");
    const failing = spawnKeylight([
      "step",
      "review",
      "--boundary",
      "implementation",
      "--prompt",
      prompt2,
      "--round",
      "1",
    ]);
    await waitForReviewers(2);
    const waiting = fx.round(prompt2, 1);
    await Bun.sleep(1500);
    writeFileSync(join(cues, "second"), "");
    expect((await failing).code).toBe(1);
    expect(await waiting).toMatchObject({ code: 1 });
  }, 30000);

  test("a resumed review keeps the reviewer it pinned, whatever the settings say now", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const prompt = fx.prompt();
    expect(await fx.round(prompt, 1, "--effort", "minimal")).toMatchObject({ code: 0 });

    writeFileSync(join(fx.repo.configDir, "config.yaml"), "profiles:\n  claude:\n    reviewer: { harness: claude }\n");
    expect(await fx.round(prompt, 2, "--effort", "minimal")).toMatchObject({ code: 0 });
    expect(fx.harness.reviewerLaunches().map((launch) => launch.program)).not.toContain("claude");
    expect(storedReviews(fx.repo).implementation?.reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "minimal",
    });
  });

  test("a newer prompt's review replaces a clean one, and the step then needs its result", async () => {
    using fx = openImplementation();
    fx.harness.review({ codex: [{ verdict: "clean" }, { verdict: "findings" }] });
    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });

    expect(await fx.round(fx.prompt("02-review-prompt-implementation.md"), 1)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toContain("review 2 of implementation has findings to remediate from round 1");
  });

  test("a prompt no round was asked for holds nothing back", () => {
    using fx = openImplementation();
    fx.prompt();
    expect(fx.evidence()).toBe("clean");
  });

  test("refuses a session that is not the step's open one", async () => {
    using fx = openImplementation();
    using _stale = scopedEnv({ KEYLIGHT_REVIEW_CONTEXT: JSON.stringify({ occurrence: "stale" }) });

    expect(await fx.round(fx.prompt(), 1)).toMatchObject({
      code: 1,
      stderr: `keylight: The ${STEP} session that asked for this review is no longer the step's open one.\n`,
    });
    expect(fx.harness.reviewerLaunches()).toEqual([]);
    expect(storedReviews(fx.repo)).toEqual({});
  });

  test("refuses a step whose skill implements nothing", async () => {
    using fx = openImplementation(`steps:\n  ${STEP}:\n    skill: kl:review-loop\n`);

    expect((await fx.round(fx.prompt(), 1)).stderr).toBe(
      `keylight: ${STEP} runs kl:review-loop, which implements nothing a workflow review checks.\n`,
    );
  });

  test("refuses a caller outside a live implementation session, or one another Keylight launched", async () => {
    using fx = openImplementation();
    {
      using _outside = scopedEnv({ KEYLIGHT_REVIEW_CONTEXT: undefined });
      expect((await fx.round(fx.prompt(), 1)).stderr).toContain(
        "keylight step review is run by the review-loop skill, in the live session of an implementation step.",
      );
    }
    using _other = scopedEnv({ KEYLIGHT_REVIEW_CONTEXT: '{"v":2}' });
    expect((await fx.round(fx.prompt(), 1)).stderr).toContain("comes from another version of Keylight");
  });

  test("a request that cannot name a round is a usage error", async () => {
    using fx = openImplementation();

    expect(await fx.round(join(fx.repo.outside, "review.md"), 1)).toMatchObject({ code: 2 });
    expect((await keylight("step", "review", "--boundary", "implementation")).code).toBe(2);
    expect((await fx.round(fx.prompt(), 1, "--harness", "gemini")).code).toBe(2);
  });

  test("the skill's own entry still suggests where the next prompt goes", () => {
    using fx = openImplementation();
    const run = Bun.spawnSync(
      [
        "bun",
        join(REVIEW_SKILL, "scripts", "review.ts"),
        "--next-prompt",
        "implementation",
        "--folder",
        fx.repo.outside,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(run.stdout.toString().trim()).toBe(join(fx.repo.outside, "reviews", PROMPT));
  });
});

const CALLER = "block:caller";

describe.serial("a workflow review in Rex", () => {
  /** The observations a review's reviewer reported, from the review's own log in the task. */
  const reviewLog = (folder: string) => {
    const file = join(folder, ".keylight-events", "reviews", "01-implementation.jsonl");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  };

  test("opens the reviewer below the session, whose hooks report to the review's own log, and closes it once clean", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ verdict: "findings" }, { verdict: "clean" }] });
    const prompt = fx.prompt();

    expect(await fx.round(prompt, 1)).toMatchObject({ code: 0 });
    const [split] = rex.splits();
    expect(split).toMatchObject({ anchor: CALLER, side: "below", focus: "false" });
    const launchId = storedReviews(fx.repo).implementation?.pane?.launchId;
    expect(reviewLog(fx.folder).map(({ event, launch }) => [event, launch])).toEqual([
      ["prompt", launchId],
      ["submission", launchId],
      ["turn-end", launchId],
    ]);
    const stepLog = join(fx.folder, ".keylight-events", `${STEP}.jsonl`);
    expect(existsSync(stepLog) ? readFileSync(stepLog, "utf8") : "").not.toContain("submission");
    // Only a supervised runner's driver prompts an idle reviewer, so a manual round takes no tells.
    expect((await keylight("step", "tell", "--reviewer", "implementation", "--", STEP, "And this.")).stderr).toContain(
      "has no supervised runner",
    );
    expect(readRecord(fx.repo).tellHistory(STEP)).toEqual([]);

    Bun.spawnSync(["sh", "-c", commit("feature.txt", "fixed", "fix the finding")], { cwd: fx.repo.checkout });
    expect(await fx.round(prompt, 2)).toMatchObject({ code: 0 });
    expect(fx.evidence()).toBe("clean");
    expect(rex.splits()).toHaveLength(1);
    await eventually(() => !rex.alive(split!.pane!), "the reviewer's pane to close");
    expect(storedReviews(fx.repo).implementation?.pane).toBeUndefined();
  }, 30000);

  test("keylight step event review logs only what a recorded launch observed", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER });
    using _rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ verdict: "findings" }] });
    expect(await fx.round(fx.prompt(), 1)).toMatchObject({ code: 0 });
    const launch = storedReviews(fx.repo).implementation?.pane?.launchId;
    const report = async (observation: Record<string, unknown>) => {
      using _stdin = pipedStdin(JSON.stringify({ folder: fx.folder, step: STEP, observations: [observation] }));
      return await keylight("step", "event", "review");
    };
    const before = reviewLog(fx.folder).length;

    expect(await report({ launch, session: "s", turn: "t", event: "interrupt" })).toEqual({
      code: 0,
      stdout: "",
      stderr: "",
    });
    expect(await report({ launch: "forged", session: "s", turn: "t", event: "interrupt" })).toMatchObject({ code: 0 });
    expect(
      reviewLog(fx.folder)
        .slice(before)
        .map(({ launch: by }) => by),
    ).toEqual([launch]);
    using _stdin = pipedStdin("not json");
    expect((await keylight("step", "event", "review")).code).not.toBe(0);
  }, 30000);

  test("under supervision the command reserves the round and the runner drives it, for the step's live launch only", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ verdict: "clean" }] });
    const prompt = fx.prompt();
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });

    expect((await fx.round(prompt, 1)).stderr).toContain("is not the live launch of");
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    const waiting = fx.round(prompt, 1);
    await eventually(() => storedReviews(fx.repo).implementation?.current.round === 1, "the round to be reserved");
    expect(rex.splits()).toEqual([]);

    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    // A runner pass: the tracking snapshot names the open occurrence's reviews, which the driver takes.
    const pass = () => {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
      return reviews;
    };
    expect(pass()).toMatchObject({
      occurrence: fx.occurrence,
      byBoundary: { implementation: { current: { round: 1 } } },
    });
    let done = false;
    void waiting.then(() => {
      done = true;
    });
    while (!done) {
      pass();
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({ code: 0 });
    expect(rex.splits()).toEqual([expect.objectContaining({ anchor: CALLER })]);
    await eventually(() => {
      pass();
      return storedReviews(fx.repo).implementation?.pane === undefined;
    }, "the runner to close the clean reviewer's pane");
  }, 30000);

  test("under supervision a tell for the reviewer revises its round, which the runner tells the idle reviewer to answer again", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ verdict: "findings", interrupt: true }, { verdict: "clean" }] });
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    const pass = () => {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
    };
    let done = false;
    const waiting = fx.round(fx.prompt(), 1);
    void waiting.then(() => {
      done = true;
    });
    const interrupted = () =>
      readFileSync(join(fx.folder, ".keylight-events", "reviews", "01-implementation.jsonl"), "utf8").includes(
        '"interrupt"',
      );
    await eventually(() => {
      pass();
      return existsSync(join(fx.folder, ".keylight-events", "reviews", "01-implementation.jsonl")) && interrupted();
    }, "the reviewer's turn to be interrupted after its findings");
    const told = storedReviews(fx.repo).implementation!.current.requestId;

    const tell = await keylight(
      "step",
      "tell",
      "--reviewer",
      "implementation",
      "--",
      STEP,
      "Check the lower bound too.",
    );
    expect(tell).toMatchObject({ code: 0, stdout: expect.stringContaining("implementation reviewer (review 1)") });
    expect(storedReviews(fx.repo).implementation!.current.requestId).not.toBe(told);
    while (!done) {
      pass();
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({ code: 0 });
    expect(rex.splits()).toHaveLength(1);
    const rounds = readFileSync(join(process.env.FAKE_HARNESS_DIR!, "reviewer", "rounds.jsonl"), "utf8").trim();
    expect(rounds.split("\n").map((line) => (JSON.parse(line) as { line: string }).line)).toEqual([
      expect.not.stringContaining("tell attempt"),
      expect.stringMatching(/It carries tell attempt [0-9a-f]{8}\.$/),
    ]);
    expect(storedReviews(fx.repo).implementation?.current.accepted).toMatchObject({ verdict: "clean" });
    step.track({ sessionRunning: true });
    expect(step.facts().tells).toEqual([
      expect.objectContaining({
        text: "Check the lower bound too.",
        state: "turn ended",
        reviewer: { reviewNumber: 1, boundary: "implementation", closed: true },
      }),
    ]);
    expect((await keylight("step", "tell", "--reviewer", "implementation", "--", STEP, "Late.")).stderr).toContain(
      "already clean",
    );

    const supervisor = rex.standIn();
    readRecord(fx.repo).recordSupervisor(supervisor, () => null);
    using _supervisor = scopedEnv({
      REX_BLOCK: supervisor,
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: undefined,
    });
    expect((await keylight("task", "wait")).stdout).toMatch(
      new RegExp(`${STEP}'s implementation reviewer's turn for tell attempt [0-9a-f]{8} ended\\. Review 1\\.`),
    );
  }, 30000);

  test("under supervision the runner reminds a reviewer that ended its turn without submitting, and a second miss stops the waiting command", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ silent: true }, { silent: true }] });
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    let done = false;
    const waiting = fx.round(fx.prompt(), 1);
    void waiting.then(() => {
      done = true;
    });
    while (!done) {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "The reviewer twice ended its turn without writing its findings for round 1 with its file-writing tool",
      ),
    });
    const rounds = readFileSync(join(process.env.FAKE_HARNESS_DIR!, "reviewer", "rounds.jsonl"), "utf8").trim();
    expect(rounds.split("\n").map((line) => (JSON.parse(line) as { line: string }).line)).toEqual([
      expect.stringContaining("round 1 of review 1"),
      expect.stringContaining("were not submitted"),
    ]);
    const [split] = rex.splits();
    expect(rex.alive(split!.pane!)).toBe(false);
    expect(storedReviews(fx.repo).implementation?.current).toMatchObject({ problem: expect.stringContaining("twice") });
  }, 30000);

  test("under supervision a Claude reviewer Rex shows idle without a hook is recorded as interrupted and told the person's words", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ claude: [{ verdict: "findings", awaitCue: "answer" }, { verdict: "clean" }] });
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    const pass = () => {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
    };
    let done = false;
    const waiting = fx.round(fx.prompt(), 1, "--harness", "claude");
    void waiting.then(() => {
      done = true;
    });
    const log = join(fx.folder, ".keylight-events", "reviews", "01-implementation.jsonl");
    await eventually(() => {
      pass();
      return existsSync(log) && readFileSync(log, "utf8").includes('"prompt"');
    }, "the reviewer's first turn to start");
    const { pane } = storedReviews(fx.repo).implementation!.pane!;
    rex.programStatus(pane, {
      app: "claude-code",
      state: "idle",
      updated_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await keylight("step", "tell", "--reviewer", "implementation", "--", STEP, "Mind the cache.")).toMatchObject(
      {
        code: 0,
      },
    );
    await eventually(() => {
      pass();
      return readFileSync(log, "utf8").includes('"interrupt"');
    }, "the quiet turn to be recorded as interrupted");
    const cues = join(process.env.FAKE_HARNESS_DIR!, "reviewer", "cues");
    mkdirSync(cues, { recursive: true });
    writeFileSync(join(cues, "answer"), "");
    while (!done) {
      pass();
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({ code: 0 });
    const rounds = readFileSync(join(process.env.FAKE_HARNESS_DIR!, "reviewer", "rounds.jsonl"), "utf8").trim();
    expect(rounds.split("\n").at(-1)).toMatch(/It carries tell attempt [0-9a-f]{8}\./);
    expect(storedReviews(fx.repo).implementation?.current.accepted).toMatchObject({ verdict: "clean" });
  }, 30000);

  test("under supervision a clean round whose pane Rex cannot close holds the waiting command and the step's evidence until the runner closes it", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    fx.harness.review({ codex: [{ verdict: "clean", awaitCue: "answer" }] });
    const cues = join(process.env.FAKE_HARNESS_DIR!, "reviewer", "cues");
    // Rex goes down once the runner has seen the pane run, and the reviewer then answers.
    rex.plan(
      [],
      [{ run: `mkdir -p '${cues}' && touch '${join(process.env.FAKE_REX_DIR!, "down")}' '${join(cues, "answer")}'` }],
    );
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    const pass = () => {
      const { reviews } = step.track({ sessionRunning: true });
      if (reviews) drive(reviews.occurrence, reviews.byBoundary);
    };
    let done = false;
    const waiting = fx.round(fx.prompt(), 1);
    void waiting.then(() => {
      done = true;
    });
    await eventually(() => {
      pass();
      return storedReviews(fx.repo).implementation?.current.accepted;
    }, "the clean round to be accepted");
    for (let i = 0; i < 15; i++) {
      pass();
      await Bun.sleep(100);
    }
    expect(done).toBe(false);
    expect(fx.evidence()).toContain("its reviewer's pane");

    rex.down(false);
    while (!done) {
      pass();
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({ code: 0 });
    expect(storedReviews(fx.repo).implementation?.pane).toBeUndefined();
    expect(fx.evidence()).toBe("clean");
  }, 30000);

  test("under supervision a round the runner cannot start reports why to the waiting command, and one with no pane is refused", async () => {
    using fx = openImplementation("", undefined, { pane: CALLER, supervised: true });
    using rex = fakeRex(fx.repo.home);
    const prompt = fx.prompt();
    appendEvent(fx.folder, STEP, { event: "launch", occurrence: fx.occurrence, launch: "L1", prompted: true });
    using _launch = scopedEnv({ KEYLIGHT_STEP_LAUNCH: "L1" });
    rex.down(true);
    const step = taskSteps(TaskRecord.open(fx.folder)!, {
      task: "demo",
      settings: loadSettings(fx.repo.configDir),
    }).step(STEP);
    const drive = reviewDriver(step, CALLER, process.env);
    const waiting = fx.round(prompt, 1);
    let done = false;
    void waiting.then(() => {
      done = true;
    });
    while (!done) {
      drive(fx.occurrence, storedReviews(fx.repo));
      await Bun.sleep(100);
    }
    expect(await waiting).toMatchObject({ code: 1, stderr: expect.stringContaining("Rex could not open") });

    using _unplaced = scopedEnv({
      KEYLIGHT_REVIEW_CONTEXT: JSON.stringify({ occurrence: fx.occurrence, supervised: true }),
    });
    expect((await fx.round(prompt, 1)).stderr).toContain("runs its reviewer in a Rex pane");
  }, 30000);
});
