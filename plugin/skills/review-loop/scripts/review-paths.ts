// Where a review's files live. A review is numbered by its prompt, and its
// files sit beside the prompt in `<NN>-<boundary>/`, one folder per round.
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Review } from "./contracts";

const BOUNDARY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const isBoundary = (name: string) => BOUNDARY.test(name);

const padded = (n: number) => String(n).padStart(2, "0");

/** The number a review prompt's file name starts with, or undefined when it has none. */
export function reviewNumberOf(prompt: string): number | undefined {
  const digits = /^(\d+)-/.exec(basename(prompt))?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** A review prompt numbered one past the highest number in `reviews`. Suggesting it reserves nothing. */
export function nextPromptPath(reviews: string, slug: string): string {
  const names = existsSync(reviews) ? readdirSync(reviews) : [];
  const numbers = names.map((name) => Number(/^(\d+)-/.exec(name)?.[1] ?? 0));
  return join(reviews, `${padded(Math.max(0, ...numbers) + 1)}-review-prompt-${slug}.md`);
}

/** A folder outside the checkout for a review nobody gave a folder to, so its files never dirty the checkout. */
export function standaloneFolder(checkout: string, env: Record<string, string | undefined>): string {
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const id = createHash("sha256").update(checkout).digest("hex").slice(0, 8);
  return join(state, "keylight-review", `${basename(checkout)}-${id}`);
}

export function reviewPaths({ prompt, reviewNumber, boundary }: Pick<Review, "prompt" | "reviewNumber" | "boundary">) {
  const dir = join(dirname(prompt), `${padded(reviewNumber)}-${boundary}`);
  return {
    dir,
    ledger: join(dir, "ledger.jsonl"),
    /** Validated findings waiting to be published, by the request they answer. */
    staged: (requestId: string) => join(dir, ".staged", `${requestId}.json`),
    round(round: number) {
      const roundDir = join(dir, `round-${padded(round)}`);
      return {
        dir: roundDir,
        findings: join(roundDir, "findings.json"),
        remediation: join(roundDir, "remediation.md"),
        output: (requestId: string) => join(roundDir, `output-${requestId}.json`),
        log: (launchId: string) => join(roundDir, `reviewer-${launchId}.log`),
      };
    },
  };
}
