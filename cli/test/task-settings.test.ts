// `keylight task settings`: the settings block of a linked task, pinned whole.

import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeRecord, writeWorkflows } from "./run-support";
import { keylight, type TempRepo, tempRepo } from "./support";

const header = (about: string, workflow = "design", profile = "claude") => [
  "task      demo",
  about,
  `workflow  ${workflow}`,
  `profile   ${profile}`,
  "",
];

async function settingsBlock(): Promise<string[]> {
  const shown = await keylight("task", "settings");
  expect(shown.stderr).toBe("");
  expect(shown.code).toBe(0);
  const lines = shown.stdout.split("\n");
  expect(lines.pop()).toBe("");
  return lines;
}

function describeTask(repo: TempRepo, frontMatter: string, title: string) {
  writeFileSync(join(repo.folder("demo"), "task.md"), `---\n${frontMatter}---\n\n# ${title}\n\nBody.\n`);
}

describe.serial("keylight task settings", () => {
  test("a linked task that has not run shows the defaults its first run takes, and creates no record", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "defaults: { workflow: research, profile: codex }\n");
    expect(await settingsBlock()).toEqual([
      ...header("about     demo", "research", "codex"),
      "research-questions  gpt-6.2-sol · high",
      "research            gpt-6.2-sol · high",
    ]);
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);

    rmSync(join(repo.folder("demo"), "task.md"));
    expect((await settingsBlock()).slice(0, 2)).toEqual(["task      demo", "workflow  research"]);
  });

  test("the record's workflow and profile govern, resolved against the settings as they are now", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    describeTask(repo, "ticket: ABC-7\n", "ABC-7: Retry uploads");
    writeRecord(repo, {}, { workflow: "direct", profile: "codex" });
    writeWorkflows(repo, "profiles:\n  codex:\n    steps:\n      pr: { model: gpt-6.1-terra, effort: low }\n");
    expect(await settingsBlock()).toEqual([
      ...header("ticket    ABC-7", "direct", "codex"),
      "grill                gpt-6.3-astra · high",
      "worktree             code",
      "implement-decisions  gpt-6.2-sol · high",
      "  ├ reviewer         opus · high",
      "  └ remediator       gpt-6.2-sol · high",
      "pr                   gpt-6.1-terra · low",
    ]);
  });

  test("a setting left out reads as the harness default, and subagents follow the session where unset", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(
      repo,
      `
profiles:
  bare:
    harness: claude
    steps:
      research: { effort: low, subagents: { model: sonnet } }
      implement-outline: { model: opus, effort: high, subagents: { effort: medium } }
      pr: { harness: codex, subagents: { model: sonnet } }
`,
    );
    writeRecord(repo, {}, { profile: "bare" });
    expect(await settingsBlock()).toEqual([
      ...header("about     demo", "design", "bare"),
      "research-questions  claude default",
      "research            claude default · low",
      "  └ subagents       sonnet",
      "tdd                 claude default",
      "structure-outline   claude default",
      "worktree            code",
      "implement-outline   opus · high",
      "  ├ implementer     opus · medium",
      "  ├ reviewer        unset in the profile",
      "  └ remediator      opus · medium",
      "pr                  codex default",
    ]);
  });

  test("a step that cannot launch says so, and its problem follows the block in full", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(
      repo,
      `
profiles:
  claude:
    steps:
      research: { harness: gemini }
      structure-outline: { args: [--sandbox, read-only] }
      implement-outline: { reviewer: { harness: other } }
`,
    );
    writeRecord(repo, {});
    const block = await settingsBlock();
    expect(block.slice(5, 14)).toEqual([
      "research-questions  opus · high",
      "  └ subagents       sonnet · high",
      "research            cannot launch",
      "tdd                 fable · high",
      "structure-outline   cannot launch",
      "worktree            code",
      "implement-outline   cannot launch",
      "pr                  opus · high",
      "",
    ]);
    expect(block.slice(14)).toEqual([
      'profile "claude", step "research": harness must be claude or codex, not "gemini"',
      expect.stringContaining(
        'Codex argument "--sandbox" conflicts with keylight\'s permission settings for "structure-outline"',
      ),
      'profile "claude", step "implement-outline": the reviewer harness must be claude or codex, not "other"',
    ]);
  });

  test("long values and labels continue on lines of their own within 45 columns", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    describeTask(repo, "", "修复上传超时，并在每次重试时记录原因和等待的时间");
    writeWorkflows(
      repo,
      `
workflows:
  long:
    description: Long names.
    steps: [a-step-whose-name-runs-well-past-the-width-of-a-phone, implement-outline]
steps:
  a-step-whose-name-runs-well-past-the-width-of-a-phone: { skill: kl:create-research, mode: headless }
profiles:
  claude:
    reviewer: { harness: codex, model: gpt-6.1-sol-with-a-verylongsuffixbeyondwidth, effort: xhigh }
`,
    );
    writeRecord(repo, {}, { workflow: "long" });
    const block = await settingsBlock();
    expect(block).toEqual([
      ...header("about     修复上传超时，并在每次重试时记录原…", "long"),
      "a-step-whose-name-runs-well-past-the-width-",
      "of-a-phone             opus · high",
      "implement-outline      opus · high",
      "  ├ implementer        opus · high",
      "  ├ reviewer           gpt-6.1-sol-with-a-",
      "                       verylongsuffixbeyondwi",
      "                       dth · xhigh",
      "  └ remediator         opus · high",
    ]);
    for (const line of block) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(45);
  });
});
