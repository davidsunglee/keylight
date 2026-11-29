import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, documentKinds, launchFor, loadSettings, workflowNamed } from "../settings";
import { tempDir } from "./support";

/** Loads the built-in settings under `yaml` as the user's file. */
function load(yaml?: string) {
  using config = tempDir();
  if (yaml !== undefined) writeFileSync(join(config.path, "workflows.yaml"), yaml);
  return loadSettings(config.path);
}

/** The ConfigError message loading `yaml` throws, with the temporary directory written as <config>. */
function problem(yaml: string): string {
  using config = tempDir();
  writeFileSync(join(config.path, "workflows.yaml"), yaml);
  try {
    loadSettings(config.path);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return err.message.replaceAll(config.path, "<config>");
  }
  throw new Error("loaded without a problem");
}

describe("loadSettings", () => {
  test("without a user file, the built-in settings, steps and profile", () => {
    const settings = load();
    expect(settings.default).toBe("design");
    expect(settings.profile).toBe("default");
    expect(settings.workflows.design).toEqual([
      "research-questions",
      "research",
      "tdd",
      "structure-outline",
      "worktree",
      "implement-outline",
      "pr",
    ]);
    expect(Object.keys(settings.workflows)).toEqual(["direct", "design", "product"]);
    expect(settings.steps.tdd).toEqual({
      title: "the technical design",
      skill: "kl:create-tdd",
      mode: "interactive",
      produces: "tdd",
    });
    expect(settings.profiles).toEqual({ default: { "*": { harness: "claude" } } });
    expect(load("")).toEqual(settings);
    expect(load("# nothing but a comment\n")).toEqual(settings);
  });

  test("the user's file adds and replaces settings, one step field and one profile entry at a time", () => {
    const settings = load(
      [
        "default: mine",
        "profile: fast",
        "workflows:",
        "  mine: [tdd, review]",
        "  direct: [grill]",
        "steps:",
        "  tdd: { mode: headless }",
        "  extra: { skill: kl:extra, mode: headless }",
        "profiles:",
        "  default:",
        '    "*": { model: opus }',
        "  fast:",
        '    "*": { harness: codex }',
        "",
      ].join("\n"),
    );
    expect(settings.default).toBe("mine");
    expect(settings.profile).toBe("fast");
    expect(settings.workflows.mine).toEqual(["tdd", "review"]);
    expect(settings.workflows.direct).toEqual(["grill"]);
    expect(settings.workflows.design).toHaveLength(7);
    expect(settings.steps.tdd).toEqual({
      title: "the technical design",
      skill: "kl:create-tdd",
      mode: "headless",
      produces: "tdd",
    });
    expect(settings.steps.extra).toEqual({ skill: "kl:extra", mode: "headless" });
    expect(settings.profiles.default).toEqual({ "*": { harness: "claude", model: "opus" } });
    expect(settings.profiles.fast).toEqual({ "*": { harness: "codex" } });
  });

  test("each malformed setting names the file and what is wrong", () => {
    expect(problem("[1, 2]\n")).toBe('<config>/workflows.yaml: expected settings as "key: value" lines');
    expect(problem("steps: [a]\n")).toBe('<config>/workflows.yaml: "steps" must hold named entries');
    expect(problem("profiles:\n  fast: [a]\n")).toBe(
      '<config>/workflows.yaml: profile "fast" must map steps to settings',
    );
    expect(problem("workflows:\n  mine: []\n")).toBe('<config>/workflows.yaml: workflow "mine" must list its steps');
    expect(problem("workflows:\n  mine: tdd\n")).toBe('<config>/workflows.yaml: workflow "mine" must list its steps');
    expect(problem("workflows:\n  mine: [tdd, nope]\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" names an unknown step "nope"',
    );
    expect(problem("steps:\n  odd: 3\n")).toBe('<config>/workflows.yaml: step "odd" must hold settings');
    expect(problem("steps:\n  odd: { mode: headless }\n")).toBe(
      '<config>/workflows.yaml: step "odd" needs either "skill" or "code"',
    );
    expect(problem("steps:\n  tdd: { code: worktree }\n")).toBe(
      '<config>/workflows.yaml: step "tdd" needs either "skill" or "code"',
    );
    expect(problem("steps:\n  odd: { code: deploy }\n")).toBe(
      '<config>/workflows.yaml: step "odd": the only code step is "code: worktree"',
    );
    expect(problem("steps:\n  odd: { skill: kl:odd }\n")).toBe(
      '<config>/workflows.yaml: step "odd" needs "mode: headless" or "mode: interactive"',
    );
    expect(problem("default: nope\n")).toBe('no workflow named "nope". Known: direct, design, product');
    expect(problem("profile: nope\n")).toBe('no profile named "nope". Known: default');
  });

  test("checks the settings before the steps, and the steps before the defaults", () => {
    expect(problem("default: nope\nworkflows:\n  mine: [nope]\nsteps:\n  odd: 3\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" names an unknown step "nope"',
    );
    expect(problem("default: nope\nsteps:\n  odd: 3\n")).toBe('<config>/workflows.yaml: step "odd" must hold settings');
  });

  test("a file that is not YAML is reported with the parser's reason", () => {
    expect(problem("workflows: [\n")).toStartWith("<config>/workflows.yaml: ");
  });
});

describe("workflowNamed and launchFor", () => {
  test("a workflow's steps, or the known names", () => {
    const settings = load();
    expect(workflowNamed(settings, "direct")).toEqual(["grill", "worktree", "implement-decisions", "review", "pr"]);
    expect(() => workflowNamed(settings, "nope")).toThrow(
      new ConfigError('no workflow named "nope". Known: direct, design, product'),
    );
  });

  test("the step's own entry wins over the harness's, which wins over every step's", () => {
    const settings = load(
      [
        "profiles:",
        "  mixed:",
        '    "*": { harness: codex, model: general, effort: low, permissions: read-only }',
        "    codex: { model: codex-model }",
        "    claude: { model: claude-model, effort: high }",
        "    tdd: { harness: claude, permissions: plan }",
        "    research: { effort: medium }",
        "",
      ].join("\n"),
    );
    expect(launchFor(settings, "mixed", "tdd")).toEqual({
      harness: "claude",
      model: "claude-model",
      effort: "high",
      permissions: "plan",
    });
    expect(launchFor(settings, "mixed", "research")).toEqual({
      harness: "codex",
      model: "codex-model",
      effort: "medium",
      permissions: "read-only",
    });
    expect(launchFor(settings, "default", "pr")).toEqual({ harness: "claude" });
    expect(() => launchFor(settings, "nope", "pr")).toThrow('no profile named "nope". Known: default, mixed');
  });

  test("a harness other than claude or codex is refused", () => {
    const settings = load('profiles:\n  odd:\n    "*": { harness: gemini }\n');
    expect(() => launchFor(settings, "odd", "tdd")).toThrow(
      new ConfigError('profile "odd", step "tdd": harness must be claude or codex, not "gemini"'),
    );
  });
});

describe("documentKinds", () => {
  test("every kind a step produces or tracks, longest first", () => {
    const kinds = documentKinds(load());
    expect(kinds.indexOf("research-questions")).toBeLessThan(kinds.indexOf("research"));
    expect([...kinds].sort()).toEqual(
      ["decisions", "pr-description", "prd", "research", "research-questions", "structure-outline", "tdd"].sort(),
    );
    expect(kinds.map((kind) => kind.length)).toEqual([...kinds.map((kind) => kind.length)].sort((a, b) => b - a));
  });
});
