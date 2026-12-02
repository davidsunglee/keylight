// `keylight task run` end to end: fake `claude` and `codex` executables stand in
// for the sessions, so each case sees which steps run in which order, what
// each session was launched with, and what the runner records and reports.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Launch } from "./fakes/harness";
import {
  banners,
  documents,
  done,
  logs,
  plain,
  readRecord,
  stepOf,
  stepRecords,
  valueAfter,
  writeRecord,
  writeWorkflows,
} from "./run-support";
import { atTerminal, FIXTURES, fakeHarness, git, keylight, scopedEnv, tempRepo } from "./support";

const SKILLS = join(import.meta.dir, "../../plugin/skills");
const HEADLESS = join(FIXTURES, "claude-headless.jsonl");
const SUBAGENT = join(FIXTURES, "claude-subagent.jsonl");
const MODEL_ERROR = join(FIXTURES, "claude-model-error.jsonl");
const UNATTENDED =
  "Nobody is watching this session. Finish the skill without asking questions; where it tells you to wait for the user, stop and say why.";
const DESIGN = ["research-questions", "research", "tdd", "structure-outline", "worktree", "implement-outline", "pr"];

describe.serial("keylight task run", () => {
  test("keeps the Rex pane it runs in from its sessions and checks", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _rex = scopedEnv({ REX_SERVER: "unix:///rex.sock", REX_BLOCK: "block:1", REX_SESSION: "session:1" });
    harness.plan({ "research-questions": [{ replay: HEADLESS, write: { "01-research-questions-demo.md": "" } }] });
    writeWorkflows(repo, 'steps:\n  research-questions:\n    check: test -z "$REX_SERVER$REX_BLOCK$REX_SESSION"\n');

    expect(await keylight("task", "run", "--until", "research-questions")).toMatchObject({ code: 0, stderr: "" });
    const [launch] = harness.launches() as [Launch];
    for (const key of ["REX_SERVER", "REX_BLOCK", "REX_SESSION"]) expect(launch.env).not.toHaveProperty(key);
  });

  test("runs the steps in workflow order, each in its own session, and marks each done", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    harness.plan({
      "research-questions": [{ replay: HEADLESS, write: { "01-research-questions-demo.md": "# Questions\n" } }],
      research: [{ replay: SUBAGENT, write: { "02-research-demo.md": "# Research\n" } }],
      tdd: [{ write: { "03-tdd-demo.md": "# TDD\n" } }],
    });
    using _terminal = atTerminal([""]);

    const result = await keylight("task", "run", "--until", "tdd");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(banners(result.stdout)).toEqual([
      "▸ research-questions  claude · headless",
      "▸ research  claude · headless",
      "▸ tdd  claude · interactive",
    ]);
    expect(plain(result.stdout)).toStartWith(
      `${documents(repo)}demo  design workflow · default profile\n\n▸ research-questions`,
    );
    expect(result.stdout).toEndWith("\nStopped after tdd.\n");

    const launches = harness.launches();
    expect(launches.map(stepOf)).toEqual(["research-questions", "research", "tdd"]);
    const folder = repo.folder("demo");
    const [questions, research, tdd] = launches as [Launch, Launch, Launch];
    expect(questions.program).toBe("claude");
    expect(questions.argv).toEqual([
      "-p",
      `/kl:create-research-questions\n\n${UNATTENDED}`,
      "--session-id",
      valueAfter(questions, "--session-id"),
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "auto",
      "--name",
      "demo · research-questions",
      "--add-dir",
      folder,
    ]);
    expect(tdd.argv).toEqual([
      "/kl:create-tdd",
      "--session-id",
      valueAfter(tdd, "--session-id"),
      "--name",
      "demo · tdd",
      "--add-dir",
      folder,
    ]);
    for (const launch of launches) {
      expect(launch.cwd).toBe(repo.checkout);
      expect(launch.env).toMatchObject({ KEYLIGHT_TASK: "demo", KEYLIGHT_TASK_FOLDER: folder });
      expect(launch.env.KEYLIGHT_TASK_WORKTREE).toBeUndefined();
    }

    const steps = stepRecords(repo);
    expect(Object.keys(steps)).toEqual(["research-questions", "research", "tdd"]);
    for (const launch of launches) {
      expect(steps[stepOf(launch) as string]).toMatchObject({
        status: "done",
        session: { harness: "claude", id: valueAfter(launch, "--session-id") },
      });
    }
    expect(new Set(launches.map((launch) => valueAfter(launch, "--session-id"))).size).toBe(3);
    expect(valueAfter(research, "--name")).toBe("demo · research");
  });

  test("prints the session's own words and tool calls, not its sub-agents', and keeps the raw stream as the log", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    harness.plan({
      "research-questions": [{ replay: SUBAGENT, write: { "01-research-questions-demo.md": "" } }],
    });

    const result = await keylight("task", "run", "--until", "research-questions");
    expect(result.code).toBe(0);
    const out = plain(result.stdout);
    expect(out).toContain(
      "▸ research-questions  claude · headless\n" +
        "  Read  /home/user/.claude/skills/keylight/skills/keylight/TASKS.md\n" +
        "  Read  /home/user/.claude/skills/keylight/skills/keylight/SUBAGENTS.md\n" +
        "  Bash  Name session and locate the task folder\n",
    );
    expect(out).toContain("  Agent  Analyze inventory CLI\n");
    expect(out).toContain("\nThe sub-agent couldn't open its brief because I gave it the wrong path.");
    expect(out).toContain("\n### Next Steps\n\nThe research questions we wrote are a query plan");
    expect(out).not.toContain("List repository files and agent config dirs");
    expect(out).not.toContain("codebase-analyzer.md");

    const [log] = logs(repo);
    expect(log).toMatch(/\/research-questions-\d{4}-\d\d-\d\dT[\d-]+Z\.jsonl$/);
    expect(readFileSync(log as string, "utf8")).toBe(readFileSync(SUBAGENT, "utf8"));
  });

  test("reads the settings again before each step, and keeps the loaded ones when the file breaks", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    const settings = join(repo.configDir, "workflows.yaml");
    harness.plan({
      "research-questions": [
        {
          replay: HEADLESS,
          write: {
            "01-research-questions-demo.md": "",
            [settings]: "profiles:\n  default:\n    research: { model: opus }\n",
          },
        },
      ],
      research: [{ replay: HEADLESS, write: { "02-research-demo.md": "", [settings]: "workflows: [\n" } }],
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
    });

    const result = await keylight("task", "run", "--until", "tdd");
    expect(result.code).toBe(0);
    const [questions, research, tdd] = harness.launches() as [Launch, Launch, Launch];
    expect(questions.argv).not.toContain("--model");
    expect(valueAfter(research, "--model")).toBe("opus");
    expect(banners(result.stdout)[1]).toBe("▸ research  claude · opus · headless");
    expect(tdd.argv).not.toContain("--model");
    expect(result.stderr).toStartWith(`keylight: keeping the settings already loaded: ${settings}: `);
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
  });

  test("an edited file that drops the next step leaves the loaded settings in place for it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(
      repo,
      "default: pair\nworkflows:\n  pair: [one, two]\nsteps:\n  one: { skill: kl:one, mode: headless }\n  two: { skill: kl:two, mode: headless }\n",
    );
    harness.plan({
      one: [{ replay: HEADLESS, write: { [join(repo.configDir, "workflows.yaml")]: "default: design\n" } }],
      two: [{ replay: HEADLESS }],
    });

    const result = await keylight("task", "run");
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(harness.launches().map(stepOf)).toEqual(["one", "two"]);
    expect(result.stdout).toEndWith("\ndemo: the pair workflow is complete.\n");
  });

  test("a task whose documents exist starts after them, and records that", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeFileSync(join(repo.folder("demo"), "02-research-demo.md"), "");
    writeFileSync(join(repo.folder("demo"), "04-structure-outline-demo.md"), "");
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });

    const result = await keylight("task", "run", "--until", "tdd");
    expect(banners(result.stdout)).toEqual(["▸ tdd  claude · interactive"]);
    const record = readRecord(repo);
    expect([record.workflow, record.profile, record.checkout]).toEqual(["design", "default", repo.checkout]);
    expect(Object.keys(stepRecords(repo))).toEqual(["research-questions", "research", "tdd"]);
  });

  test("--workflow and --profile on a task under way replace the recorded ones", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeWorkflows(repo, 'profiles:\n  other:\n    "*": { model: sonnet }\n');
    writeRecord(repo, done("research-questions", "research"));
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });

    await keylight("task", "run", "--profile", "other", "--until", "tdd");
    expect(valueAfter(harness.launches()[0] as Launch, "--model")).toBe("sonnet");
    expect(readRecord(repo).profile).toBe("other");

    expect(await keylight("task", "run", "--workflow", "nope")).toEqual({
      code: 1,
      stdout: documents(repo),
      stderr: 'keylight: no workflow named "nope". Known: direct, design, product\n',
    });
    expect(readRecord(repo).workflow).toBe("design");
  });

  test("--dry-run launches nothing and writes no state, log, worktree or check result", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    const marker = join(repo.outside, "checked");
    writeWorkflows(repo, `steps:\n  pr: { check: "touch ${marker}" }\n`);
    writeRecord(repo, done("research-questions", "research", "tdd", "structure-outline"));
    const before = readFileSync(join(repo.folder("demo"), ".keylight.json"), "utf8");

    const result = await keylight("task", "run", "--dry-run", "--profile", "default");
    // The plan prints shell words, so a temp path with a space or quote is quoted.
    const path = repo.folder("demo");
    const folder = /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(plain(result.stdout)).toBe(
      [
        "demo  design workflow · default profile",
        "",
        "▸ worktree  code",
        "",
        "▸ implement-outline  claude · interactive",
        "  in <task worktree>",
        `  claude /kl:implement-outline --session-id ${result.stdout.match(/--session-id ([\w-]+)/)?.[1]} --name 'demo · implement-outline' --add-dir ${folder}`,
        "",
        "▸ pr  claude · headless",
        "  in <task worktree>",
        `  claude -p '/kl:open-pr\n\n${UNATTENDED}' --session-id ${[...result.stdout.matchAll(/--session-id ([\w-]+)/g)][1]?.[1]} --output-format stream-json --verbose --permission-mode auto --name 'demo · pr' --add-dir ${folder}`,
        "",
      ].join("\n"),
    );
    expect(harness.launches()).toEqual([]);
    expect(readFileSync(join(repo.folder("demo"), ".keylight.json"), "utf8")).toBe(before);
    expect(logs(repo)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(git(repo.checkout, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("a step in the worktree waits for the worktree step, which creates it and records where", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    const path = join(repo.home, ".keylight/workspaces/demo/demo-repo");
    writeRecord(repo, done("research-questions", "research", "tdd", "structure-outline", "worktree"));

    expect(await keylight("task", "run")).toEqual({
      code: 1,
      stdout: `${documents(repo)}demo  design workflow · default profile\n`,
      stderr:
        "\nkeylight: implement-outline is not finished: it runs in the task worktree, and the worktree step has not run.\n" +
        "Next:  keylight task run\n",
    });
    expect(harness.launches()).toEqual([]);

    writeRecord(repo, done("research-questions", "research", "tdd", "structure-outline"));
    harness.plan({ pr: [{ replay: HEADLESS, write: { "05-pr-description-demo.md": "" } }] });
    using _terminal = atTerminal([""]);
    const result = await keylight("task", "run");
    expect(result.code).toBe(0);
    const base = git(repo.checkout, "rev-parse", "HEAD");
    expect(plain(result.stdout)).toStartWith(
      `${documents(repo)}demo  design workflow · default profile\n\n▸ worktree  code\n  created ${path} on branch demo\n\n▸ implement-outline`,
    );
    expect(result.stdout).toEndWith("\ndemo: the design workflow is complete.\n");
    const launches = harness.launches();
    expect(launches.map(stepOf)).toEqual(["implement-outline", "pr"]);
    for (const launch of launches) {
      expect(launch.cwd).toBe(path);
      expect(launch.env).toMatchObject({ KEYLIGHT_TASK_WORKTREE: path, KEYLIGHT_BASE_COMMIT: base });
    }
    const record = readRecord(repo);
    expect(record.taskWorktree).toEqual({ path, baseCommit: base });
    expect(DESIGN.map((step) => record.step(step)?.status)).toEqual(DESIGN.map(() => "done"));
    expect(existsSync(join(path, ".artifacts/tasks/demo/task.md"))).toBe(true);
  });

  test("the opening message adds the step's prompt, filled in, and the repository's prompt file before the personal one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeWorkflows(
      repo,
      [
        "default: one",
        "workflows:",
        "  one: [note]",
        "steps:",
        "  note:",
        "    skill: kl:note",
        "    mode: interactive",
        "    prompt: |",
        "      Task {{ task }} in {{link}}, folder {{ folder }}, worktree {{ task_worktree }}, base {{ base_commit }}.",
        "      Skills {{ skills }}, unknown {{ nope }}.",
        "",
      ].join("\n"),
    );
    mkdirSync(join(repo.configDir, "prompts"));
    writeFileSync(join(repo.configDir, "prompts/note.md"), "  Personal addition.\n");

    await keylight("task", "run", "--fresh");
    const filled =
      `Task demo in .artifacts/tasks/demo, folder ${repo.folder("demo")}, worktree <task worktree>, base <base commit>.\n` +
      `Skills ${SKILLS}, unknown {{ nope }}.`;
    expect(harness.launches()[0]?.argv[0]).toBe(`/kl:note\n\n${filled}\n\nPersonal addition.`);

    mkdirSync(join(repo.checkout, ".keylight/prompts"), { recursive: true });
    writeFileSync(join(repo.checkout, ".keylight/prompts/note.md"), "Repository addition.");
    await keylight("task", "run", "--fresh", "--from", "note");
    expect(harness.launches()[1]?.argv[0]).toBe(`/kl:note\n\n${filled}\n\nRepository addition.`);
  });
});

describe.serial("finishing a step", () => {
  const CHECKS = [
    "default: checks",
    "workflows:",
    "  checks: [produce, phased, checked]",
    "steps:",
    "  produce: { skill: kl:p, mode: headless, produces: notes }",
    "  phased: { skill: kl:q, mode: headless, phases: plan }",
    `  checked: { skill: kl:r, mode: headless, check: 'test -f "$KEYLIGHT_TASK_FOLDER/ok" || { echo first >&2; echo "no ok file" >&2; exit 1; }' }`,
    "",
  ].join("\n");
  const notFinished = (step: string, why: string) =>
    `\nkeylight: ${step} is not finished: ${why}\nNext:  keylight task run\n`;

  test("a step is done only when its document, its phases and its check are all there", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(repo, CHECKS);
    const run = async (writes: Record<string, Record<string, string>> = {}) => {
      harness.plan(
        Object.fromEntries(
          ["produce", "phased", "checked"].map((step) => [step, [{ replay: HEADLESS, write: writes[step] }]]),
        ),
      );
      return keylight("task", "run");
    };

    const unwritten = await run();
    expect(unwritten.code).toBe(1);
    expect(unwritten.stderr).toBe(notFinished("produce", "no notes document was written to the task folder."));
    expect(readRecord(repo).step("produce")?.status).toBe("open");

    expect((await run({ produce: { "01-notes-demo.md": "" } })).stderr).toBe(
      notFinished("phased", "there is no plan document."),
    );
    expect(readRecord(repo).step("produce")?.status).toBe("done");
    expect((await run({ phased: { "02-plan-demo.md": "# Plan\n" } })).stderr).toBe(
      notFinished("phased", "02-plan-demo.md has no phases."),
    );
    const partial = "## ✅ Phase 1: one\n\n```md\n## Phase 9: an example\n```\n\n### Phase 2: two\n";
    expect((await run({ phased: { "03-plan-demo.md": partial } })).stderr).toBe(
      notFinished("phased", "1 of 2 phases are marked done in 03-plan-demo.md."),
    );
    expect(
      (await run({ phased: { "03-plan-demo.md": partial.replace("### Phase 2", "### ✅ Phase 2") } })).stderr,
    ).toBe(notFinished("checked", "its check did not pass: no ok file."));
    const finished = await run({ checked: { ok: "" } });
    expect(finished).toMatchObject({ code: 0, stderr: "" });
    expect(finished.stdout).toEndWith("\ndemo: the checks workflow is complete.\n");
    expect(harness.launches().map(stepOf)).toEqual([
      "produce",
      "produce",
      "phased",
      "phased",
      "phased",
      "phased",
      "checked",
      "checked",
    ]);
  });

  test("a failed check with nothing on stderr says only that it did not pass", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(
      repo,
      "default: one\nworkflows:\n  one: [only]\nsteps:\n  only: { skill: kl:o, mode: headless, check: 'exit 1' }\n",
    );
    harness.plan({ only: [{ replay: HEADLESS }] });
    expect((await keylight("task", "run")).stderr).toBe(notFinished("only", "its check did not pass."));
  });

  test("a headless Claude session that reports an error, exits nonzero or ends without a result is not finished", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    harness.plan({
      "research-questions": [
        { replay: MODEL_ERROR },
        { replay: HEADLESS, exit: 3 },
        { stdout: 'not json\n{"type":"assistant","message":{"content":[{"type":"text","text":"Halfway."}]}}\n' },
      ],
    });

    const failed = await keylight("task", "run");
    expect(failed.code).toBe(1);
    const [log] = logs(repo);
    const id = valueAfter(harness.launches()[0] as Launch, "--session-id");
    expect(failed.stderr).toBe(
      "\nkeylight: research-questions is not finished: There's an issue with the selected model (no-such-model). " +
        "It may not exist or you may not have access to it. Run --model to pick a different model.\n" +
        `Log:  ${log}\nInspect:  cd ${repo.checkout} && claude --resume ${id}\nNext:  keylight task run\n`,
    );
    expect(readRecord(repo).step("research-questions")).toMatchObject({ status: "open", session: { id: id } });

    expect((await keylight("task", "run")).stderr).toStartWith(
      "\nkeylight: research-questions is not finished: the session exited with status 3.\nLog:  ",
    );
    const ended = await keylight("task", "run");
    expect(ended.stderr).toStartWith(
      "\nkeylight: research-questions is not finished: the session ended without a result.\n",
    );
    expect(ended.stdout).toContain("\nHalfway.\n");
    expect(logs(repo)).toHaveLength(3);
  });
});

describe.serial("going back to a step", () => {
  test("--from continues a finished interactive step's session; --fresh starts a new one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, {
      ...done("research-questions", "research"),
      tdd: { harness: "claude", session: "tdd-session" },
    });
    writeFileSync(join(repo.folder("demo"), "03-tdd-demo.md"), "");
    using _terminal = atTerminal(["", ""]);

    const reopened = await keylight("task", "run", "--from", "tdd", "--until", "tdd");
    expect(reopened.code).toBe(0);
    expect(banners(reopened.stdout)).toEqual(["▸ tdd  claude · interactive · resuming"]);
    expect(harness.launches()[0]?.argv).toEqual(["--resume", "tdd-session", "--add-dir", repo.folder("demo")]);

    const fresh = await keylight("task", "run", "--from", "tdd", "--until", "tdd", "--fresh");
    expect(banners(fresh.stdout)).toEqual(["▸ tdd  claude · interactive"]);
    const started = harness.launches()[1] as Launch;
    const id = valueAfter(started, "--session-id");
    expect(id).not.toBe("tdd-session");
    expect(started.argv[0]).toBe("/kl:create-tdd");
    expect(readRecord(repo).step("tdd")).toMatchObject({ status: "done", session: { id: id } });
  });

  test("--fresh starts an open step over, and only the first step of the run is reopened", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, {
      ...done("research-questions", "research"),
      tdd: { status: "open", harness: "claude", session: "open-tdd" },
      "structure-outline": { harness: "claude", session: "outline-session" },
    });
    harness.plan({
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
      "structure-outline": [{ write: { "04-structure-outline-demo.md": "" } }],
    });
    using _terminal = atTerminal(["", ""]);

    await keylight("task", "run", "--fresh", "--until", "structure-outline");
    const [tdd, outline] = harness.launches() as [Launch, Launch];
    expect(tdd.argv).not.toContain("--resume");
    expect(outline.argv).not.toContain("--resume");
  });

  test("a headless step and a step whose harness changed start new sessions", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeRecord(repo, {
      "research-questions": { harness: "claude", session: "rq-session" },
      research: {},
      tdd: { status: "open", harness: "codex", session: "codex-session" },
    });
    harness.plan({
      "research-questions": [{ replay: HEADLESS, write: { "01-research-questions-demo.md": "" } }],
      research: [{ replay: HEADLESS, write: { "02-research-demo.md": "" } }],
    });

    await keylight("task", "run", "--from", "research-questions", "--until", "research");
    expect(harness.launches()[0]?.argv).not.toContain("--resume");
    await keylight("task", "run", "--until", "tdd");
    const tdd = harness.launches()[2] as Launch;
    expect(stepOf(tdd)).toBe("tdd");
    expect(tdd.argv).not.toContain("--resume");
  });
});

describe.serial("profiles", () => {
  test("Claude sub-agent settings reach the session as Claude Code's own variables", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeWorkflows(
      repo,
      'profiles:\n  default:\n    "*": { subagents: { model: haiku, effort: low } }\n    tdd: { subagents: { model: opus } }\n',
    );
    harness.plan({
      "research-questions": [{ replay: HEADLESS, write: { "01-research-questions-demo.md": "" } }],
      research: [{ replay: HEADLESS, write: { "02-research-demo.md": "" } }],
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
    });

    const result = await keylight("task", "run", "--until", "tdd");
    expect(banners(result.stdout)).toEqual([
      "▸ research-questions  claude · headless · sub-agents haiku · low",
      "▸ research  claude · headless · sub-agents haiku · low",
      "▸ tdd  claude · interactive · sub-agents opus",
    ]);
    const [questions, , tdd] = harness.launches() as [Launch, Launch, Launch];
    expect(questions.env).toMatchObject({
      CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
      CLAUDE_CODE_SUBAGENT_EFFORT: "low",
    });
    expect(tdd.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_MODEL: "opus", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" });
    expect(tdd.env.CLAUDE_CODE_SUBAGENT_EFFORT).toBeUndefined();

    const dry = await keylight("task", "run", "--dry-run", "--from", "tdd", "--until", "tdd", "--fresh");
    expect(plain(dry.stdout)).toContain(
      "\n  CLAUDE_CODE_SUBAGENT_MODEL=opus CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 claude /kl:create-tdd ",
    );
  });

  test("a profile entry sets model, effort, permissions and extra arguments, the step's own entry winning", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(
      repo,
      [
        "profiles:",
        "  default:",
        '    "*": { model: sonnet, effort: high, args: ["--verbose-ish"] }',
        "    claude: { effort: medium }",
        "    research-questions: { model: opus, permissions: plan }",
        "",
      ].join("\n"),
    );
    harness.plan({ "research-questions": [{ replay: HEADLESS }] });

    await keylight("task", "run", "--until", "research-questions");
    const launch = harness.launches()[0] as Launch;
    expect(launch.argv.slice(launch.argv.indexOf("--permission-mode"))).toEqual([
      "--permission-mode",
      "plan",
      "--model",
      "opus",
      "--effort",
      "medium",
      "--name",
      "demo · research-questions",
      "--verbose-ish",
      "--add-dir",
      repo.folder("demo"),
    ]);
  });

  test("a Codex profile runs headless steps with codex exec and resumes the interactive session Codex filed", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeWorkflows(
      repo,
      'profile: cx\nprofiles:\n  cx:\n    "*": { harness: codex, subagents: { model: haiku } }\n    codex: { model: gpt-x, effort: medium }\n',
    );
    harness.plan({
      "research-questions": [{ write: { "01-research-questions-demo.md": "" } }],
      research: [{ write: { "02-research-demo.md": "" } }],
      tdd: [{ codexSessions: ["codex-tdd", "codex-later"] }, {}],
    });
    const folder = repo.folder("demo");

    const first = await keylight("task", "run", "--until", "tdd");
    expect(first.code).toBe(1);
    expect(first.stderr).toBe(
      "\nkeylight: tdd is not finished: no tdd document was written to the task folder.\nNext:  keylight task run\n",
    );
    expect(banners(first.stdout)).toEqual([
      "▸ research-questions  codex · gpt-x · medium · headless",
      "▸ research  codex · gpt-x · medium · headless",
      "▸ tdd  codex · gpt-x · medium · interactive",
    ]);
    const [questions, , tdd] = harness.launches() as [Launch, Launch, Launch];
    const options = [
      "-m",
      "gpt-x",
      "-c",
      'model_reasoning_effort="medium"',
      "-s",
      "workspace-write",
      "--add-dir",
      folder,
    ];
    expect(questions.program).toBe("codex");
    expect(questions.argv).toEqual([
      "exec",
      ...options,
      `Run the \`kl:create-research-questions\` skill.\n\n${UNATTENDED}`,
    ]);
    expect(tdd.argv).toEqual([...options, "Run the `kl:create-tdd` skill."]);
    expect(questions.env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    const record = readRecord(repo);
    expect(record.step("research-questions")).toEqual({
      status: "done",
      changedAt: expect.any(String),
      session: { harness: "codex" },
    });
    expect(record.step("tdd")).toMatchObject({ status: "open", session: { harness: "codex", id: "codex-tdd" } });

    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    const resumed = await keylight("task", "run", "--until", "tdd");
    expect(resumed.code).toBe(0);
    expect(harness.launches()[3]?.argv).toEqual(["resume", ...options, "codex-tdd"]);
  });

  test("a headless Codex session that exits nonzero is not finished", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(repo, 'profiles:\n  default:\n    "*": { harness: codex, permissions: read-only }\n');
    harness.plan({ "research-questions": [{ exit: 2 }] });

    expect((await keylight("task", "run")).stderr).toBe(
      "\nkeylight: research-questions is not finished: the session exited with status 2.\nNext:  keylight task run\n",
    );
    expect(harness.launches()[0]?.argv.slice(0, 4)).toEqual(["exec", "-s", "read-only", "--add-dir"]);
  });

  test("an interactive Codex session Codex did not file, or filed unreadably, leaves nothing to resume", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    writeWorkflows(repo, 'profiles:\n  default:\n    "*": { harness: codex }\n');
    writeRecord(repo, done("research-questions", "research"));
    harness.plan({ tdd: [{}] });
    const now = new Date();
    const today = join(
      harness.codexHome,
      "sessions",
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    );
    mkdirSync(today, { recursive: true });
    const later = new Date(now.getTime() + 60_000);
    writeFileSync(join(today, "rollout-garbled.jsonl"), "not a session\n");
    utimesSync(join(today, "rollout-garbled.jsonl"), later, later);
    writeFileSync(join(today, "notes.txt"), "");

    await keylight("task", "run", "--until", "tdd");
    expect(readRecord(repo).step("tdd")).toEqual({
      status: "open",
      changedAt: expect.any(String),
      session: { harness: "codex" },
    });
  });

  test("an unknown profile or harness is a settings error", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _harness = fakeHarness();
    expect((await keylight("task", "run", "--profile", "nope")).stderr).toBe(
      'keylight: no profile named "nope". Known: default\n',
    );
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
    writeWorkflows(repo, "profiles:\n  default:\n    research: { harness: gemini }\n");
    writeRecord(repo, done("research-questions"));
    expect((await keylight("task", "run")).stderr).toBe(
      'keylight: profile "default", step "research": harness must be claude or codex, not "gemini"\n',
    );
  });

  test("a step later in the run that cannot launch stops the run before its first step", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(repo, "profiles:\n  default:\n    tdd: { harness: gemini }\n");
    writeRecord(repo, done("research-questions"));

    expect((await keylight("task", "run")).stderr).toBe(
      'keylight: profile "default", step "tdd": harness must be claude or codex, not "gemini"\n',
    );
    expect(harness.launches()).toEqual([]);
    harness.plan({ research: [{ replay: HEADLESS, write: { "02-research-demo.md": "" } }] });
    expect((await keylight("task", "run", "--until", "research")).code).toBe(0);
    expect(harness.launches().map(stepOf)).toEqual(["research"]);
  });
});

describe.serial("a task whose worktree has been removed", () => {
  const BEFORE_PR = done("research-questions", "research", "tdd", "structure-outline", "worktree", "implement-outline");

  test("run refuses a step that works there before starting it, and the worktree command brings it back", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    const removed = join(repo.home, "removed");
    const path = join(repo.home, ".keylight/workspaces/demo/demo-repo");
    writeRecord(repo, BEFORE_PR, { taskWorktree: { path: removed, baseCommit: "abc" } });
    harness.plan({ pr: [{ replay: HEADLESS, write: { "05-pr-description-demo.md": "" } }] });

    expect(await keylight("task", "run")).toEqual({
      code: 1,
      stdout: `${documents(repo)}demo  design workflow · default profile\n`,
      stderr:
        `\nkeylight: pr is not finished: it runs in the task worktree, which is no longer at ${removed}.\n` +
        "Next:  keylight task worktree\n",
    });
    expect(harness.launches()).toEqual([]);
    expect(readRecord(repo).step("pr")).toBeUndefined();

    expect((await keylight("task", "worktree")).code).toBe(0);
    expect((await keylight("task", "run")).code).toBe(0);
    expect(harness.launches().map((launch) => [stepOf(launch), launch.cwd])).toEqual([["pr", path]]);
  });

  test("status marks the worktree removed and names the command while a step still needs it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const removed = join(repo.home, "removed");
    writeRecord(repo, BEFORE_PR, { taskWorktree: { path: removed } });

    const pending = plain((await keylight("task", "status")).stdout).split("\n");
    expect(pending[2]).toBe(`worktree  ${removed}  (removed)`);
    expect(pending.slice(-3)).toEqual(["folder    ../artifacts/demo-repo/demo", "Next:  keylight task worktree", ""]);

    writeRecord(repo, done(...DESIGN), { taskWorktree: { path: removed } });
    const finished = plain((await keylight("task", "status")).stdout).split("\n");
    expect(finished[2]).toBe(`worktree  ${removed}  (removed)`);
    expect(finished.slice(-2)).toEqual(["folder    ../artifacts/demo-repo/demo", ""]);
  });

  test("status shows a worktree that is still there as before", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, BEFORE_PR, { taskWorktree: { path: repo.checkout } });

    const lines = plain((await keylight("task", "status")).stdout).split("\n");
    expect(lines[2]).toBe(`worktree  ${repo.checkout}`);
    expect(lines.at(-2)).toBe("folder    ../artifacts/demo-repo/demo");
  });
});

describe.serial("a task whose profile has gone from the settings", () => {
  const GONE = 'no profile named "old". Known: default';
  const FIX = "Next:  keylight task run --profile default";

  test("run names the command that records another profile, and that command continues the task", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, done("research-questions"), { profile: "old" });
    harness.plan({ research: [{ replay: HEADLESS, write: { "02-research-demo.md": "" } }] });

    expect(await keylight("task", "run", "--until", "research")).toEqual({
      code: 1,
      stdout: documents(repo),
      stderr: `keylight: ${GONE}\n${FIX}\n`,
    });
    expect(harness.launches()).toEqual([]);

    expect((await keylight("task", "run", "--profile", "default", "--until", "research")).code).toBe(0);
    expect(harness.launches().map(stepOf)).toEqual(["research"]);
    expect(readRecord(repo).profile).toBe("default");
  });

  test("a profile name the settings do not define is never recorded over the task's own", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _harness = fakeHarness();
    writeRecord(repo, done("research-questions"));

    expect((await keylight("task", "run", "--profile", "nope")).stderr).toBe(
      'keylight: no profile named "nope". Known: default\n',
    );
    expect(readRecord(repo).profile).toBe("default");
  });

  test("a task with every step done still says so", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, done(...DESIGN), { profile: "old" });

    expect(await keylight("task", "run")).toEqual({
      code: 0,
      stdout: `${documents(repo)}Every step of design is done for demo.\n`,
      stderr: "",
    });
  });

  test("status shows every step, leaves the launch of unstarted ones blank and names the fix once", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeRecord(repo, done("research-questions"), { profile: "old" });

    expect(await keylight("task", "status")).toEqual({
      code: 0,
      stdout: [
        "task      demo",
        "workflow  design  (profile old)",
        "  ✓ research-questions  01-research-questions-demo.md",
        "  ▸ research            ",
        "  · tdd                 ",
        "  · structure-outline   ",
        "  · worktree            code",
        "  · implement-outline   ",
        "  · pr                  ",
        "folder    ../artifacts/demo-repo/demo",
        GONE,
        FIX,
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  test("status reports a harness the settings name wrongly for each step it affects", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "profiles:\n  default:\n    review: { harness: gemini }\n");
    writeFileSync(join(repo.folder("demo"), "03-decisions-demo.md"), "## ✅ Phase 1: a\n");
    writeRecord(repo, done("grill", "worktree", "implement-decisions"), { workflow: "direct" });

    expect(await keylight("task", "status")).toEqual({
      code: 0,
      stdout: [
        "task      demo",
        "workflow  direct  (profile default)",
        "  ✓ grill                03-decisions-demo.md",
        "  ✓ worktree             ",
        "  ✓ implement-decisions  03-decisions-demo.md  1/1 phases",
        "  ▸ review               ",
        "  · pr                   claude · headless",
        "folder    ../artifacts/demo-repo/demo",
        'profile "default", step "review": harness must be claude or codex, not "gemini"',
        "",
      ].join("\n"),
      stderr: "",
    });
  });
});

describe.serial("keylight task status", () => {
  test("shows each step's document, phase progress and settings, and the worktree", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, 'profiles:\n  default:\n    "*": { model: opus, subagents: { effort: low } }\n');
    const folder = repo.folder("demo");
    writeFileSync(join(folder, "01-research-questions-demo.md"), "");
    writeFileSync(join(folder, "02-research-demo.md"), "");
    writeFileSync(join(folder, "03-decisions-demo.md"), "## ✅ Phase 1: a\n## Phase 2: b\n");
    writeRecord(
      repo,
      { grill: {}, worktree: {}, "implement-decisions": { status: "open" } },
      { workflow: "direct", taskWorktree: { path: repo.outside } },
    );

    expect(await keylight("task", "status")).toEqual({
      code: 0,
      stdout: [
        "task      demo",
        "workflow  direct  (profile default)",
        `worktree  ${repo.outside}`,
        "  ✓ grill                03-decisions-demo.md",
        "  ✓ worktree             ",
        "  ▸ implement-decisions  03-decisions-demo.md  1/2 phases",
        "  · review               claude · opus · headless · sub-agents low",
        "  · pr                   claude · opus · headless · sub-agents low",
        "folder    ../artifacts/demo-repo/demo",
        "",
      ].join("\n"),
      stderr: "",
    });
  });

  test("a started or finished step shows its document even when its launch settings are no longer valid", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, 'profiles:\n  default:\n    "*": { harness: gemini }\n');
    writeFileSync(join(repo.folder("demo"), "03-decisions-demo.md"), "## ✅ Phase 1: a\n");
    writeRecord(
      repo,
      { ...done("grill", "worktree", "implement-decisions", "review"), pr: { status: "open" } },
      {
        workflow: "direct",
      },
    );

    expect(await keylight("task", "status")).toEqual({
      code: 0,
      stdout: [
        "task      demo",
        "workflow  direct  (profile default)",
        "  ✓ grill                03-decisions-demo.md",
        "  ✓ worktree             ",
        "  ✓ implement-decisions  03-decisions-demo.md  1/1 phases",
        "  ✓ review               ",
        "  ▸ pr                   ",
        "folder    ../artifacts/demo-repo/demo",
        "",
      ].join("\n"),
      stderr: "",
    });
  });
});
