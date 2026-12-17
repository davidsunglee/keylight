// A workflow review end to end: a task whose implementation runs in its
// worktree under the role-aware fake harness (fakes/harness.ts), whose
// session asks for review rounds through the installed skill's round command
// and whose reviewer launches answer from the review plan. The reviewer's
// system policy checks read fixture folders in place of the host's own.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeHarness, fakeHarness, scopedEnv, type TempRepo, tempRepo } from "./support";

export const REVIEW_SKILL = join(import.meta.dir, "..", "..", "plugin", "skills", "review-loop");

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
 * implements in it, with `config` appended to the user's settings, the fake
 * harness first on PATH and the reviewer's policy fixtures in place.
 */
export function reviewScenario(config = ""): ReviewScenario {
  const repo = tempRepo({ tasks: ["demo"] });
  const harness = fakeHarness();
  const policy = reviewerPolicy(repo.outside);
  const env = scopedEnv({ ...policy.env, PATH: `${policy.bin}:${process.env.PATH}` });
  writeFileSync(
    join(repo.configDir, "config.yaml"),
    `defaults: { workflow: build }\nworkflows:\n  build: { description: Implement it., steps: [worktree, implement-outline] }\n${config}`,
  );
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
