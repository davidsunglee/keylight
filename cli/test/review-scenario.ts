// A workflow review end to end: a task whose implementation runs in its
// worktree under the role-aware fake harness (fakes/harness.ts), whose
// session asks for review rounds through the installed skill's round command
// and whose reviewer launches answer from the review plan. The reviewer's
// system policy checks read fixture folders in place of the host's own.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecord, writeRecord } from "./run-support";
import {
  type FakeHarness,
  fakeHarness,
  finishedOutline,
  git,
  keylight,
  scopedEnv,
  type TempRepo,
  tempRepo,
} from "./support";

export const REVIEW_SKILL = join(import.meta.dir, "..", "..", "plugin", "skills", "review-loop");
export const STEP = "implement-outline";
export const PROMPT = "01-review-prompt-implementation.md";
const RUNNER = "block:runner";

/**
 * Fixture folders standing in for the host's system policy and Claude Code
 * home, under `root`, and a `bin` for the front of PATH whose `sh` points the
 * policy checks at them.
 */
export function reviewerPolicy(root: string) {
  const at = (...parts: string[]) => join(root, ...parts);
  const bin = at("policy-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "sh"),
    `#!/bin/sh
case "$1" in
  */check-system-rules.sh) exec /bin/sh "$1" "$FIXTURE_SYSTEM_CONFIG" ;;
  */check-managed-settings.sh) exec /bin/sh "$1" "$FIXTURE_CLAUDE_MANAGED" "$FIXTURE_MANAGED_PREFERENCES" ;;
  *) exec /bin/sh "$@" ;;
esac
`,
    { mode: 0o755 },
  );
  mkdirSync(at("system"), { recursive: true });
  const claudeReviewSkill = at("claude-home", "skills", "code-review");
  mkdirSync(claudeReviewSkill, { recursive: true });
  writeFileSync(join(claudeReviewSkill, "SKILL.md"), "# code-review\n");
  return {
    bin,
    claudeReviewSkill,
    env: {
      CLAUDE_CONFIG_DIR: at("claude-home"),
      FIXTURE_SYSTEM_CONFIG: at("system", "codex"),
      FIXTURE_CLAUDE_MANAGED: at("system", "claude"),
      FIXTURE_MANAGED_PREFERENCES: at("system", "preferences"),
    },
  };
}

export interface ReviewScenario extends Disposable {
  repo: TempRepo;
  harness: FakeHarness;
}

/**
 * Task `demo` in a repository whose workflow `build` creates the worktree and
 * implements in it an outline whose phases are done and plan no review, with
 * `config` appended to the user's settings, the fake harness first on PATH and
 * the reviewer's policy fixtures in place.
 */
export function reviewScenario(config = ""): ReviewScenario {
  const repo = tempRepo({ tasks: ["demo"] });
  const harness = fakeHarness();
  const policy = reviewerPolicy(repo.outside);
  const env = scopedEnv({
    ...policy.env,
    PATH: `${policy.bin}:${process.env.PATH}`,
    // Only a scenario that supplies its own Rex pane may start a native reviewer.
    REX_SERVER: undefined,
    REX_BLOCK: undefined,
    REX_SESSION: undefined,
  });
  writeFileSync(
    join(repo.configDir, "config.yaml"),
    `defaults: { workflow: build }\nworkflows:\n  build: { description: Implement it., steps: [worktree, implement-outline] }\n${config}`,
  );
  finishedOutline(repo.folder("demo"));
  return {
    repo,
    harness,
    [Symbol.dispose]: () => {
      env[Symbol.dispose]();
      harness[Symbol.dispose]();
      repo[Symbol.dispose]();
    },
  };
}

/** A session's command that commits `file` holding `text` in its checkout. */
export const commit = (file: string, text: string, message: string) =>
  `printf '%s\\n' '${text}' > ${file} && git add ${file} && git -c user.name=Test -c user.email=test@example.com commit -q -m '${message}'`;

/** A session's command that writes the numbered review prompt `name` in the task's reviews, based on the task worktree's base. */
export const writePrompt = (name: string) =>
  `mkdir -p "$KEYLIGHT_TASK_FOLDER/reviews" && printf -- '---\\nbase: %s\\n---\\n\\n# Review\\n' "$KEYLIGHT_BASE_COMMIT" > "$KEYLIGHT_TASK_FOLDER/reviews/${name}"`;

/** A session's command that asks the installed skill's round command for round `round` of the review `prompt` numbers. */
export const askForRound = (prompt: string, boundary: string, round: number, ...choices: string[]) =>
  [
    `bun ${join(REVIEW_SKILL, "scripts", "review.ts")}`,
    `--boundary ${boundary} --prompt "$KEYLIGHT_TASK_FOLDER/reviews/${prompt}" --round ${round}`,
    ...choices,
  ].join(" ");

/**
 * Task `demo` with its implementation step open in session "s1" of `harness`
 * and its worktree at the checkout, the environment of that step's live
 * session, and a commit to review.
 */
export function openImplementation(
  config = "",
  profile?: string,
  context: Record<string, unknown> = {},
  harness: "claude" | "codex" = "claude",
) {
  const fx = reviewScenario(config);
  const base = git(fx.repo.checkout, "rev-parse", "HEAD");
  writeRecord(
    fx.repo,
    { worktree: {}, [STEP]: { status: "open", session: "s1", harness } },
    {
      taskWorktree: { path: fx.repo.checkout, baseCommit: base },
      ...(profile && { profile }),
    },
  );
  if (context.supervised) {
    // A supervised step is opened by its runner, which the record names.
    const record = readRecord(fx.repo);
    record.takeRunner(RUNNER, () => null);
    record.openStep(STEP, { harness, id: "s1" }, { pane: RUNNER });
  }
  const occurrence = readRecord(fx.repo).step(STEP)!.occurrence!;
  const folder = fx.repo.folder("demo");
  const session = {
    KEYLIGHT_TASK: "demo",
    KEYLIGHT_TASK_FOLDER: folder,
    KEYLIGHT_STEP: STEP,
    KEYLIGHT_REVIEW_CONTEXT: JSON.stringify({ occurrence, ...context }),
    // A native reviewer's private directory goes under the temporary folder, which the fixture removes.
    TMPDIR: join(fx.repo.outside, "tmp"),
  };
  mkdirSync(session.TMPDIR, { recursive: true });
  const env = scopedEnv(session);
  Bun.spawnSync(["sh", "-c", commit("feature.txt", "first", "add the feature")], { cwd: fx.repo.checkout });
  /** The review prompt `name`, measured from `from`: the task worktree's base unless given. */
  const prompt = (name = PROMPT, from = base) => {
    mkdirSync(join(folder, "reviews"), { recursive: true });
    const path = join(folder, "reviews", name);
    writeFileSync(path, `---\nbase: ${from}\n---\n\n# Review\n`);
    return path;
  };
  const reviewRound = (boundary: string, path: string, n: number, ...choices: string[]) =>
    keylight("step", "review", "--boundary", boundary, "--prompt", path, "--round", String(n), ...choices);
  const round = (path: string, n: number, ...choices: string[]) => reviewRound("implementation", path, n, ...choices);
  const evidence = () => {
    const record = readRecord(fx.repo);
    const checked = record.progress(STEP).checkEvidence(record.step(STEP)?.occurrence);
    return "problem" in checked ? checked.problem : "clean";
  };
  return {
    ...fx,
    folder,
    occurrence,
    base,
    prompt,
    round,
    reviewRound,
    evidence,
    [Symbol.dispose]: () => {
      env[Symbol.dispose]();
      fx[Symbol.dispose]();
    },
  };
}
