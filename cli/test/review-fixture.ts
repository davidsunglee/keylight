// What the review-loop runtime's checks share: a repository with one change to
// review, a task folder for its reviews, and scripted reviewers
// (cli/test/fakes/reviewer.ts) first on the reviewer's PATH.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RoundOutcome } from "../../plugin/skills/review-loop/scripts/drive-round";
import type { ReviewAct } from "./fakes/review-answers";
import { reviewerPolicy } from "./review-scenario";
import { git, tempDir } from "./support";

const FAKE = join(import.meta.dir, "fakes", "reviewer.ts");

export type Plan = {
  claude?: ReviewAct[];
  codex?: ReviewAct[];
  startup?: string;
  inheritedHooks?: string[];
  mcpServers?: string[];
  stubbornServers?: boolean;
};

function commit(checkout: string, file: string, content: string, message: string) {
  writeFileSync(join(checkout, file), content);
  git(checkout, "add", file);
  git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
}

/** The lines of a JSON Lines file, or none when it is missing. */
export function readLines<T>(file: string): T[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

export function reviewRepo() {
  const root = tempDir();
  const at = (...parts: string[]) => join(root.path, ...parts);
  const checkout = at("checkout");
  mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  commit(checkout, "sample.txt", "upper bound: 10\n", "sample");
  const base = git(checkout, "rev-parse", "HEAD");
  commit(checkout, "sample.txt", "upper bound: 10\nrequired: 11\n", "require 11");
  const bin = at("bin");
  mkdirSync(bin);
  for (const program of ["claude", "codex"])
    writeFileSync(join(bin, program), `#!/bin/sh\nexec bun "${FAKE}" ${program} "$@"\n`, { mode: 0o755 });
  const policy = reviewerPolicy(root.path);
  const fake = at("fake");
  mkdirSync(join(fake, "cues"), { recursive: true });
  const inherited = Object.entries(process.env).filter(([key]) => !/^(KEYLIGHT_|REX_|CLAUDE|CODEX_)/.test(key));
  const env: Record<string, string> = {
    ...(Object.fromEntries(inherited) as Record<string, string>),
    ...policy.env,
    PATH: [policy.bin, bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    FAKE_REVIEWER_DIR: fake,
    CODEX_HOME: at("codex-home"),
    XDG_STATE_HOME: at("state"),
  };
  const reviews = at("task", "reviews");
  mkdirSync(reviews, { recursive: true });
  return {
    root,
    at,
    checkout,
    base,
    bin,
    fake,
    claudeReviewSkill: policy.claudeReviewSkill,
    reviews,
    env,
    plan(plan: Plan) {
      writeFileSync(join(fake, "plan.json"), JSON.stringify(plan));
    },
    cue(name: string) {
      writeFileSync(join(fake, "cues", name), "");
    },
    prompt(name: string, front = `base: ${base}`) {
      const path = join(reviews, name);
      writeFileSync(path, `---\n${front}\n---\n\n# Review\n`);
      return path;
    },
    commit: (file: string, content: string, message: string) => commit(checkout, file, content, message),
  };
}

export function published(outcome: RoundOutcome | { refused: string }): string {
  if (!("published" in outcome)) throw new Error(`expected a published round: ${JSON.stringify(outcome)}`);
  return outcome.published;
}
