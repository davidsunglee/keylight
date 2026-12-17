#!/usr/bin/env bun
// The round command. Runs one round of a numbered review against the review
// folder beside its prompt and prints where the round's accepted findings are.
// Repeating a command returns, joins or recovers the same round; it never
// starts a second reviewer for it.
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Review, ReviewerHarness, ReviewerSettings } from "./contracts";
import { driveRound, type RoundWork } from "./drive-round";
import { applyReviewerChoices, reviewLifecycle } from "./lifecycle";
import { isBoundary, nextPromptPath, reviewNumberOf, standaloneFolder } from "./review-paths";
import { checkoutRoot, resolveBase, reviewerChoiceProblem, reviewerMode, reviewerSession } from "./reviewer-session";
import { standaloneStore } from "./standalone-store";

const USAGE = `Usage:
  bun review.ts --boundary <name> --prompt <path> --round <n>
                [--harness claude|codex] [--model <model>] [--effort <effort>]
                [--replacement-context <brief>]
  bun review.ts --next-prompt <slug> [--folder <dir>]

Runs round <n> of the review numbered by its prompt, from inside the Git
checkout under review, and prints the path of the round's accepted findings.
A round whose reviewer conversation is gone exits 3; retry it with
--replacement-context.

--next-prompt prints where the next review prompt goes in <dir>/reviews,
reserving nothing.`;

/** The reviewer of a review nobody chose one for. */
const STANDALONE_REVIEWER: ReviewerSettings = { harness: "codex", model: "gpt-6.1-sol", effort: "high" };

const WAIT_MS = 1000;
const LOST = 3;
const USAGE_ERROR = 2;

const OPTIONS = {
  boundary: { type: "string" },
  prompt: { type: "string" },
  round: { type: "string" },
  harness: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  "replacement-context": { type: "string" },
  "next-prompt": { type: "string" },
  folder: { type: "string" },
  help: { type: "boolean" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];

function fail(problem: string, code = 1): number {
  console.error(problem);
  return code;
}

function nextPrompt(slug: string, folder: string | undefined, checkout: string | undefined): number {
  if (!isBoundary(slug))
    return fail(`The slug must be lowercase kebab case, such as phase-3, not ${slug}.`, USAGE_ERROR);
  if (!folder && !checkout) return fail("Give a --folder, or run from inside a Git checkout.", USAGE_ERROR);
  const reviews = join(folder ? resolve(folder) : standaloneFolder(checkout!, process.env), "reviews");
  mkdirSync(reviews, { recursive: true });
  console.log(nextPromptPath(reviews, slug));
  return 0;
}

function roundRequest(values: Values) {
  const { boundary, prompt, round } = values;
  if (!boundary || !prompt || !round) return `--boundary, --prompt and --round are required.\n\n${USAGE}`;
  if (!isBoundary(boundary)) return `The boundary must be lowercase kebab case, such as phase-3, not ${boundary}.`;
  const reviewNumber = reviewNumberOf(prompt);
  if (reviewNumber === undefined)
    return `The review prompt's file name must start with its number, such as 03-review-prompt-phase-3.md, not ${prompt}.`;
  if (!/^[1-9]\d*$/.test(round)) return `The round must be a positive whole number, not ${round}.`;
  const explicit: Partial<ReviewerSettings> = {
    ...(values.harness !== undefined && { harness: values.harness as ReviewerHarness }),
    ...(values.model !== undefined && { model: values.model }),
    ...(values.effort !== undefined && { effort: values.effort }),
  };
  const reviewer = applyReviewerChoices(STANDALONE_REVIEWER, explicit);
  const problem = reviewerChoiceProblem(reviewer);
  if (problem) return problem;
  return { boundary, prompt: resolve(prompt), round: Number(round), reviewNumber, explicit, reviewer };
}

/** Why waiting on a round should stop: the review moved on, or the launch waited on ended without a result. */
function changedWhileWaiting(review: Review, next: Review | undefined, waitedOn: string | undefined) {
  if (next?.reviewNumber !== review.reviewNumber || next.current.round !== review.current.round)
    return `Review ${review.reviewNumber} moved past round ${review.current.round} while this command waited.`;
  // A lost conversation is left to the next pass, which reports it as lost.
  const { launch, accepted, lost, problem } = next.current;
  if (waitedOn && !launch && !accepted && !lost && problem) return problem;
}

/** Drives the round until it is published or fails, waiting while another process works on it. */
async function followRound(review: Review, work: RoundWork, read: () => Review | undefined): Promise<number> {
  let waitedOn: string | undefined;
  for (let pass = 0; ; pass++) {
    const outcome = await driveRound(review, work);
    if ("published" in outcome) {
      console.log(outcome.published);
      return 0;
    }
    if ("problem" in outcome) return fail(outcome.problem, "lost" in outcome ? LOST : 1);
    if (pass === 0) console.error(`${outcome.waiting} Waiting for it to finish.`);
    waitedOn = review.current.launch?.launchId ?? waitedOn;
    await Bun.sleep(WAIT_MS);
    if (work.signal?.aborted) return fail("The review was interrupted while waiting.");
    const next = read();
    const stop = changedWhileWaiting(review, next, waitedOn);
    if (stop) return fail(stop);
    review = next!;
  }
}

async function runRound(values: Values, checkout: string): Promise<number> {
  const request = roundRequest(values);
  if (typeof request === "string") return fail(request, USAGE_ERROR);
  const mode = reviewerMode(process.env);
  if (typeof mode !== "string") return fail(mode.problem);
  const store = standaloneStore(dirname(request.prompt));
  const lifecycle = reviewLifecycle(store);
  const decision = lifecycle.requestRound({
    ...request,
    requestId: crypto.randomUUID(),
    base: resolveBase(checkout, request.prompt, process.env),
    replacementContext: values["replacement-context"],
  });
  if ("refused" in decision) return fail(decision.refused, decision.lost ? LOST : 1);
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    const session = reviewerSession(checkout, process.env);
    const work = { lifecycle, session, owner: process.pid, signal: interrupt.signal };
    return await followRound(decision.review, work, () => store.read()[request.boundary]);
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}

async function main(argv: string[]): Promise<number> {
  let values: Values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true }));
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${USAGE}`, USAGE_ERROR);
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const checkout = checkoutRoot(process.cwd(), process.env);
  if (values["next-prompt"] !== undefined) return nextPrompt(values["next-prompt"], values.folder, checkout);
  if (!checkout) return fail("Run the review from inside the Git checkout under review.", USAGE_ERROR);
  return runRound(values, checkout);
}

process.exitCode = await main(Bun.argv.slice(2));
