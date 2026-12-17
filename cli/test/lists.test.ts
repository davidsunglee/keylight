// Lists and settings, read back as YAML and asserted on by field.

import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../settings";
import { done, writeRecord, writeWorkflows } from "./run-support";
import { fakeHarness, keylight, scopedEnv, type TempRepo, tempRepo } from "./support";

const today = () => new Date().toISOString().slice(0, 10);

/** The command's output, which must succeed, read back as YAML. */
// biome-ignore lint/suspicious/noExplicitAny: parsed YAML, asserted on by field
async function facts(...argv: string[]): Promise<any> {
  const result = await keylight(...argv);
  if (result.code !== 0 || result.stderr) throw new Error(`keylight ${argv.join(" ")} failed: ${result.stderr}`);
  return Bun.YAML.parse(result.stdout);
}

describe.serial("keylight task list", () => {
  test("lists stored tasks newest first, with each one's ticket, title, link, workflow and step", async () => {
    // A description edited by hand may quote its ticket and end its lines with CRLF.
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(
      join(repo.folder("demo"), "task.md"),
      '---\r\ntask: demo\r\nticket: "ABC-12"\r\n---\r\n\r\n# ABC-12: Page by offset\r\n\r\nBody.\r\n',
    );
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeRecord(repo, done("research-questions"));
    mkdirSync(repo.folder("older"));
    writeFileSync(join(repo.folder("older"), "task.md"), "# A description\n");
    utimesSync(repo.folder("older"), new Date("2024-03-01T12:00:00Z"), new Date("2024-03-01T12:00:00Z"));
    mkdirSync(repo.folder(".hidden"));
    writeFileSync(join(repo.root, repo.name, "a-file"), "");

    expect(await facts("task", "list")).toEqual({
      repo: "demo-repo",
      tasks: [
        {
          task: "demo",
          title: "ABC-12: Page by offset",
          ticket: "ABC-12",
          linked: true,
          workflow: "design",
          step: "research",
          changed: today(),
        },
        { task: "older", title: "A description", started: false, changed: "2024-03-01" },
      ],
    });
  });

  test("says when a task has finished its workflow, or follows one the settings no longer define", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "workflows:\n  one: { description: One step., steps: [research] }\n");
    writeRecord(repo, done("research"), { workflow: "one" });
    expect((await facts("task", "list")).tasks).toEqual([
      { task: "demo", title: "demo", linked: true, workflow: "one", finished: true, changed: today() },
    ]);

    writeWorkflows(repo, "");
    expect((await facts("task", "list")).tasks).toEqual([
      {
        task: "demo",
        title: "demo",
        linked: true,
        workflow: "one",
        problem: 'no workflow named "one". Known: direct, design, product, research',
        changed: today(),
      },
    ]);
  });

  test("lists nothing when nothing is stored for the repository", async () => {
    using _repo = tempRepo();
    expect(await facts("task", "list")).toEqual({ repo: "demo-repo", tasks: [] });
  });
});

describe.serial("keylight workflow list", () => {
  test("lists each workflow with its description and steps, the user's beside the built-ins", async () => {
    using repo = tempRepo();
    writeWorkflows(repo, "workflows:\n  mine:\n    description: Just the design.\n    steps: [tdd]\n");
    const listed = await facts("workflow", "list");
    expect(listed.default).toBe("design");
    expect(listed.workflows.map(({ workflow }: { workflow: string }) => workflow)).toEqual([
      "direct",
      "design",
      "product",
      "research",
      "mine",
    ]);
    expect(listed.workflows[3]).toEqual({
      workflow: "research",
      description:
        "A question about the current system, or research to read before choosing a shape. Ends at the research document.",
      steps: ["research-questions", "research"],
    });
    expect(listed.workflows[4]).toEqual({ workflow: "mine", description: "Just the design.", steps: ["tdd"] });
  });

  test("for a task, lists the steps each workflow would still run", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeFileSync(join(repo.folder("demo"), "02-research-demo.md"), "");
    const remaining = async () =>
      Object.fromEntries(
        (await facts("workflow", "list", "--task", "demo")).workflows.map(
          ({ workflow, remaining }: { workflow: string; remaining: string[] }) => [workflow, remaining],
        ),
      );
    const after = ["tdd", "structure-outline", "worktree", "implement-outline", "pr"];
    const expected = {
      direct: ["grill", "worktree", "implement-decisions", "review", "pr"],
      design: after,
      product: ["prd", ...after],
      research: [],
    };
    expect(await remaining()).toEqual(expected);
    expect(await facts("workflow", "list", "--task", "demo")).toMatchObject({ task: "demo" });

    writeRecord(repo, done("research-questions", "research"), { workflow: "research" });
    expect(await facts("workflow", "list", "--task", "demo")).toMatchObject({ task: "demo", workflow: "research" });
    expect(await remaining()).toEqual(expected);
  });
});

function projectSettings(repo: TempRepo, yaml: string) {
  const dir = join(repo.checkout, ".keylight");
  mkdirSync(dir);
  writeFileSync(join(dir, "config.yaml"), yaml);
}

describe.serial("keylight profile list", () => {
  test("lists the effective default and each profile's harness, including project profiles", async () => {
    using repo = tempRepo();
    writeWorkflows(repo, "defaults: { profile: codex }\nprofiles: { fast: { harness: claude } }");
    projectSettings(repo, "defaults: { profile: local }\nprofiles: { local: { harness: codex } }");
    expect(await facts("profile", "list")).toEqual({
      default: "local",
      profiles: [
        { profile: "claude", harness: "claude" },
        { profile: "codex", harness: "codex" },
        { profile: "fast", harness: "claude" },
        { profile: "local", harness: "codex" },
      ],
    });
  });
});

describe.serial("inspecting settings", () => {
  test("outside a checkout uses the user's defaults and ignores KEYLIGHT_TASK", async () => {
    using repo = tempRepo();
    using _env = scopedEnv({ KEYLIGHT_TASK: "missing" });
    writeWorkflows(repo, "defaults: { workflow: research, profile: codex }");
    projectSettings(repo, "defaults: { profile: claude }");
    process.chdir(repo.outside);
    const shown = await facts("workflow", "show", "--sources");
    expect(shown).toMatchObject({
      workflow: "research",
      profile: "codex",
      sources: { workflow: "user", profile: "user", steps: "built-in" },
    });
    expect(shown.files.project).toBeUndefined();
    expect((await facts("profile", "list")).default).toBe("codex");
    expect(await facts("profile", "show")).toEqual({
      profile: "codex",
      ...(await facts("config", "show")).profiles.codex,
    });
    expect(readdirSync(repo.root)).toEqual([]);
  });

  test("workflow show resolves every step in order with explicit choices, even for a linked task", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _env = scopedEnv({ KEYLIGHT_TASK: "demo" });
    using harness = fakeHarness();
    writeRecord(repo, done("research"), { workflow: "research", profile: "codex" });
    writeWorkflows(
      repo,
      `
defaults: { workflow: direct, profile: codex }
workflows:
  mine: { description: My plan., steps: [research, structure-outline, worktree, pr] }
profiles:
  claude:
    steps:
      research: { effort: medium }
`,
    );
    projectSettings(
      repo,
      `
steps:
  research: { mode: interactive, prompt: private, check: "touch unexpected" }
profiles:
  claude:
    harness-defaults:
      claude: { model: custom, effort: high }
`,
    );
    const plain = await facts("workflow", "show", "mine", "--profile", "claude");
    expect(plain.files).toBeUndefined();
    expect(plain.steps[0]).toEqual({
      step: "research",
      skill: "kl:create-research",
      mode: "interactive",
      produces: "research",
      launch: { harness: "claude", model: "custom", effort: "medium", subagents: { model: "sonnet", effort: "high" } },
    });
    const shown = await facts("workflow", "show", "mine", "--profile", "claude", "--sources");
    expect(shown).toMatchObject({
      workflow: "mine",
      profile: "claude",
      description: "My plan.",
      sources: { workflow: "command line", profile: "command line", description: "user", steps: "user" },
    });
    expect(shown.steps.map(({ step }: { step: string }) => step)).toEqual([
      "research",
      "structure-outline",
      "worktree",
      "pr",
    ]);
    expect(shown.steps[0].sources).toEqual({
      skill: "built-in",
      mode: "project",
      produces: "built-in",
      launch: { harness: "built-in", model: "project", effort: "user", subagents: "built-in" },
    });
    expect(shown.steps[1].launch).toEqual({ harness: "codex", model: "gpt-6.2-sol", effort: "high" });
    expect(shown.steps[2]).toEqual({ step: "worktree", code: "worktree", sources: { code: "built-in" } });
    expect(shown.steps[3].sources.launch.effort).toBe("project");
    expect(readdirSync(repo.checkout)).not.toContain("unexpected");
    expect(harness.launches()).toEqual([]);
  });

  test("profile show traces the surviving fields when the project switches harnesses", async () => {
    using repo = tempRepo();
    writeWorkflows(
      repo,
      `
profiles:
  claude:
    harness-defaults:
      codex: { effort: medium }
    steps:
      research: { model: personal, args: ["--extra"] }
`,
    );
    projectSettings(
      repo,
      `
defaults: { profile: claude }
profiles:
  claude:
    steps:
      research: { harness: codex, model: local }
`,
    );
    const shown = await facts("profile", "show", "--sources");
    expect(shown.profile).toBe("claude");
    expect(shown.steps.research).toEqual({ harness: "codex", model: "local" });
    expect(shown.sources.profile).toBe("project");
    expect(shown.sources.steps.research).toEqual({ harness: "project", model: "project" });
    expect(shown.sources["harness-defaults"].codex).toEqual({ model: "built-in", effort: "user" });
    expect((await facts("profile", "show", "codex", "--sources")).sources.profile).toBe("command line");
    const research = (await facts("workflow", "show", "research", "--sources")).steps[1];
    expect(research.launch).toEqual({ harness: "codex", model: "local", effort: "medium" });
    expect(research.sources.launch).toEqual({ harness: "project", model: "project", effort: "user" });
  });

  test("config show round trips as settings and --sources attributes fields to the files read", async () => {
    using repo = tempRepo();
    writeWorkflows(repo, 'steps: { research: { prompt: "custom prompt" } }');
    projectSettings(
      repo,
      `
defaults: { workflow: direct }
workflows:
  direct: { description: Just review., steps: [review] }
steps:
  research: { mode: headless }
profiles:
  codex:
    steps:
      pr: { args: [--verbose], permissions: read-only }
`,
    );
    process.chdir(join(repo.checkout, ".keylight"));
    const merged = loadSettings(repo.configDir, repo.checkout);
    const plain = await keylight("config", "show");
    expect(Bun.YAML.parse(plain.stdout)).toEqual(merged);
    writeFileSync(join(repo.outside, "config.yaml"), plain.stdout);
    expect(loadSettings(repo.outside)).toEqual(merged);
    const { files, sources, ...settings } = await facts("config", "show", "--sources");
    expect(settings).toEqual(merged);
    expect(files).toEqual({
      "built-in": join(import.meta.dir, "..", "config.yaml"),
      user: join(repo.configDir, "config.yaml"),
      project: join(repo.checkout, ".keylight", "config.yaml"),
    });
    expect(sources.defaults).toEqual({ workflow: "project", profile: "built-in" });
    expect(sources.workflows.direct).toBe("project");
    expect(sources.steps.research).toMatchObject({ skill: "built-in", prompt: "user", mode: "project" });
    expect(sources.profiles.codex.steps.pr).toEqual({ args: "project", permissions: "project" });
  });

  test("profile and workflow show the merged reviewer, and --sources names where each field came from", async () => {
    using repo = tempRepo();
    writeWorkflows(repo, "profiles:\n  claude:\n    reviewer: { effort: medium }\n");
    projectSettings(
      repo,
      "profiles:\n  claude:\n    steps:\n      implement-outline: { reviewer: { model: gpt-6.1-terra } }\n",
    );
    const profile = await facts("profile", "show", "--sources");
    expect(profile.reviewer).toEqual({ harness: "codex", model: "gpt-6.1-sol", effort: "medium" });
    expect(profile.sources.reviewer).toEqual({ harness: "built-in", model: "built-in", effort: "user" });
    expect(profile.sources.steps["implement-outline"]).toEqual({ reviewer: { model: "project" } });
    const implement = (await facts("workflow", "show", "design", "--sources")).steps[5];
    expect(implement.reviewer).toEqual({ harness: "codex", model: "gpt-6.1-terra", effort: "medium" });
    expect(implement.sources.reviewer).toEqual({ harness: "built-in", model: "project", effort: "user" });
    const config = await facts("config", "show", "--sources");
    expect(config.profiles.codex.reviewer).toEqual({ harness: "claude", model: "opus", effort: "high" });
    expect(config.sources.profiles.claude.reviewer).toEqual({ harness: "built-in", model: "built-in", effort: "user" });
  });

  test("workflow show reports launch problems and omits Claude-only subagents from Codex launches", async () => {
    using repo = tempRepo();
    writeWorkflows(
      repo,
      `
profiles:
  codex:
    steps:
      research-questions: { harness: other }
      research: { args: [--sandbox, read-only], subagents: { model: sonnet } }
`,
    );
    const { steps } = await facts("workflow", "show", "research", "--profile", "codex", "--sources");
    expect(steps[0].problem).toContain("harness must be claude or codex");
    expect(steps[0].launch).toBeUndefined();
    expect(steps[1].problem).toContain("conflicts with keylight's permission settings");
    expect(steps[1].launch.subagents).toBeUndefined();
    expect(steps[1].sources.launch.subagents).toBeUndefined();
  });

  test("rejects unknown names and ambiguous arguments", async () => {
    using _repo = tempRepo();
    for (const [args, error] of [
      [["profile", "show", "constructor"], 'no profile named "constructor". Known: claude, codex'],
      [["workflow", "show", "bad"], 'no workflow named "bad"'],
      [["workflow", "show", "--profile", "bad"], 'no profile named "bad"'],
      [["workflow", "show", "--profile", "claude", "--profile", "codex"], "--profile can be given only once"],
      [["workflow", "show", "a", "b"], "too many arguments"],
      [["profile", "show", "a", "b"], "too many arguments"],
      [["config", "show", "a"], "takes no arguments"],
    ] as const) {
      const result = await keylight(...args);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(error);
    }
  });
});
