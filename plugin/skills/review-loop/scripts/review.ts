#!/usr/bin/env bun
// The round command. Runs one round of a numbered review and prints where the
// round's accepted findings are. Outside a Keylight workflow the reviews are
// kept beside the prompt; a live implementation session hands its review to
// Keylight, which keeps it in the task as the step's evidence.
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { reviewLifecycle } from "./lifecycle";
import { isBoundary, nextPromptPath, standaloneFolder } from "./review-paths";
import { checkoutRoot } from "./reviewer-session";
import { runRound, USAGE_ERROR } from "./round-command";
import { standaloneStore } from "./standalone-store";

const USAGE = `Usage:
  bun review.ts --boundary <name> --prompt <path> --round <n>
                [--harness claude|codex] [--model <model>] [--effort <effort>]
                [--replacement-context <brief>]
  bun review.ts --next-prompt <slug> [--folder <dir>]

Runs round <n> of the review numbered by its prompt, from inside the Git
checkout under review, and prints the path of the round's accepted findings.
Inside Rex the reviewer opens in a pane below this one, kept through
remediation and closed once the review is clean; outside Rex it runs
headless. A round whose reviewer conversation is gone exits 3; retry it with
--replacement-context.

--next-prompt prints where the next review prompt goes in <dir>/reviews,
reserving nothing.`;

/** Set by Keylight for the live session of an open implementation step. */
const WORKFLOW_CONTEXT = "KEYLIGHT_REVIEW_CONTEXT";

const MISMATCH =
  "This Keylight does not take the review the installed review-loop skill asks for. Update Keylight and refresh the installed plugin to the same version, then retry the round; the review stays open.";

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

/** Hands the round to Keylight, which checks the session asking for it; a failure there is never retried here. */
async function forward(argv: string[]): Promise<number> {
  const keylight = Bun.which("keylight");
  if (!keylight)
    return fail(
      "This session runs a Keylight workflow step, whose reviews Keylight keeps, and `keylight` is not on PATH. Put it on PATH and retry the round; the review stays open.",
    );
  const child = Bun.spawn([keylight, "step", "review", ...argv], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "pipe",
  });
  // Keylight ends the round's reviewer on its own interruption, so a signal meant for this command goes to it.
  const relay = (signal: NodeJS.Signals) => child.kill(signal);
  process.on("SIGINT", relay).on("SIGTERM", relay);
  let said = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stderr) {
    process.stderr.write(chunk);
    said += decoder.decode(chunk, { stream: true });
  }
  const code = await child.exited;
  if (/^keylight: unknown (command|option)/m.test(said)) console.error(MISMATCH);
  return code;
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
  if (values["next-prompt"] === undefined && process.env[WORKFLOW_CONTEXT]) return forward(argv);
  const checkout = checkoutRoot(process.cwd(), process.env);
  if (values["next-prompt"] !== undefined) return nextPrompt(values["next-prompt"], values.folder, checkout);
  if (!checkout) return fail("Run the review from inside the Git checkout under review.", USAGE_ERROR);
  const code = await runRound(values, {
    checkout,
    env: process.env,
    pane: process.env.REX_BLOCK || undefined,
    store(prompt) {
      const store = standaloneStore(dirname(prompt));
      return { lifecycle: reviewLifecycle(store), read: (boundary) => store.read()[boundary] };
    },
  });
  if (code === USAGE_ERROR) console.error(`\n${USAGE}`);
  return code;
}

process.exitCode = await main(Bun.argv.slice(2));
