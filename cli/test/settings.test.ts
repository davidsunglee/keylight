import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../errors";
import { loadSettings, type ResolvedWorkflow, resolveWorkflow } from "../settings";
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
    expect(settings.workflows.design?.steps).toEqual([
      "research-questions",
      "research",
      "tdd",
      "structure-outline",
      "worktree",
      "implement-outline",
      "pr",
    ]);
    expect(settings.workflows.research).toEqual({
      description:
        "A question about the current system, or research to read before choosing a shape. Ends at the research document.",
      steps: ["research-questions", "research"],
    });
    expect(Object.keys(settings.workflows)).toEqual(["direct", "design", "product", "research"]);
    for (const workflow of Object.values(settings.workflows)) expect(workflow.description).not.toBe("");
    expect(settings.steps.tdd).toEqual({
      title: "the technical design",
      skill: "kl:create-tdd",
      mode: "interactive",
      produces: "tdd",
    });
    for (const name of ["implement-outline", "implement-decisions"]) {
      expect(settings.steps[name]).toMatchObject({ mode: "interactive", confirm: false, in: "worktree" });
    }
    expect(load("")).toEqual(settings);
    expect(load("# nothing but a comment\n")).toEqual(settings);
  });

  test("the user's file adds and replaces settings, one step field and one profile entry at a time", () => {
    const settings = load(
      [
        "default: mine",
        "profile: fast",
        "workflows:",
        "  mine: { description: Mine., steps: [tdd, review] }",
        "  direct:",
        "    description: Only the grilling.",
        "    steps: [grill]",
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
    expect(settings.workflows.mine).toEqual({ description: "Mine.", steps: ["tdd", "review"] });
    expect(settings.workflows.direct).toEqual({ description: "Only the grilling.", steps: ["grill"] });
    expect(settings.workflows.design?.steps).toHaveLength(7);
    expect(settings.steps.tdd).toEqual({
      title: "the technical design",
      skill: "kl:create-tdd",
      mode: "headless",
      produces: "tdd",
    });
    expect(settings.steps.extra).toEqual({ skill: "kl:extra", mode: "headless" });
    expect(settings.profiles.default?.["*"]).toEqual({ harness: "claude", model: "opus" });
    expect(settings.profiles.fast).toEqual({ "*": { harness: "codex" } });
  });

  test("each malformed setting names the file and what is wrong", () => {
    expect(problem("[1, 2]\n")).toBe('<config>/workflows.yaml: expected settings as "key: value" lines');
    expect(problem("steps: [a]\n")).toBe('<config>/workflows.yaml: "steps" must hold named entries');
    expect(problem("profiles:\n  fast: [a]\n")).toBe(
      '<config>/workflows.yaml: profile "fast" must map steps to settings',
    );
    expect(problem("workflows:\n  mine: { description: Mine., steps: [] }\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" must list its steps',
    );
    expect(problem("workflows:\n  mine: { description: Mine., steps: tdd }\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" must list its steps',
    );
    expect(problem("workflows:\n  mine: { description: Mine., steps: [tdd, nope] }\n")).toBe(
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
    expect(problem("default: nope\n")).toBe('no workflow named "nope". Known: direct, design, product, research');
    expect(problem("profile: nope\n")).toBe('no profile named "nope". Known: default, codex');
  });

  test("a workflow written as a list of steps, or without a description, shows the form to write it in", () => {
    expect(problem("workflows:\n  mine: [tdd, review]\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" is a list of steps, and needs a description beside them. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [tdd, review]",
    );
    expect(problem("workflows:\n  mine: { steps: [tdd] }\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" needs a description of when it fits. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [tdd]",
    );
    expect(problem('workflows:\n  mine: { description: " ", steps: [tdd] }\n')).toStartWith(
      '<config>/workflows.yaml: workflow "mine" needs a description of when it fits.',
    );
    expect(problem("workflows:\n  mine: tdd\n")).toBe(
      '<config>/workflows.yaml: workflow "mine" must hold a description and its steps. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [<step>, <step>]",
    );
  });

  test("checks the settings before the steps, and the steps before the defaults", () => {
    expect(
      problem("default: nope\nworkflows:\n  mine: { description: Mine., steps: [nope] }\nsteps:\n  odd: 3\n"),
    ).toBe('<config>/workflows.yaml: workflow "mine" names an unknown step "nope"');
    expect(problem("default: nope\nsteps:\n  odd: 3\n")).toBe('<config>/workflows.yaml: step "odd" must hold settings');
  });

  test("a file that is not YAML is reported with the parser's reason", () => {
    expect(problem("workflows: [\n")).toStartWith("<config>/workflows.yaml: ");
  });
});

describe("resolveWorkflow", () => {
  const launches = (resolved: ResolvedWorkflow) => Object.fromEntries(resolved.steps.map((s) => [s.name, s.launch]));

  test("the default profile launches both research steps with Sonnet sub-agents and the outline in Codex", () => {
    const settings = load();
    const claude = { harness: "claude", model: "opus", effort: "high" } as const;
    const research = { ...claude, subagents: { model: "sonnet", effort: "high" } };
    const fable = { ...claude, model: "fable" };
    expect(launches(resolveWorkflow(settings, "product", "default"))).toEqual({
      "research-questions": research,
      research,
      prd: fable,
      tdd: fable,
      "structure-outline": { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      worktree: undefined,
      "implement-outline": claude,
      pr: claude,
    });
    expect(launches(resolveWorkflow(settings, "direct", "default"))).toEqual({
      grill: fable,
      worktree: undefined,
      "implement-decisions": claude,
      review: claude,
      pr: claude,
    });
  });

  test("the codex profile uses Astra for grilling, PRD and TDD and Sol elsewhere, all at high effort", () => {
    const settings = load();
    const sol = { harness: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
    const astra = { ...sol, model: "gpt-6.3-astra" };
    expect(launches(resolveWorkflow(settings, "product", "codex"))).toEqual({
      "research-questions": sol,
      research: sol,
      prd: astra,
      tdd: astra,
      "structure-outline": sol,
      worktree: undefined,
      "implement-outline": sol,
      pr: sol,
    });
    expect(launches(resolveWorkflow(settings, "direct", "codex"))).toEqual({
      grill: astra,
      worktree: undefined,
      "implement-decisions": sol,
      review: sol,
      pr: sol,
    });
  });

  test("a workflow's steps in order, or the known names", () => {
    const settings = load();
    expect(resolveWorkflow(settings, "direct", "default").steps.map((s) => s.name)).toEqual([
      "grill",
      "worktree",
      "implement-decisions",
      "review",
      "pr",
    ]);
    expect(() => resolveWorkflow(settings, "nope", "default")).toThrow(
      new ConfigError('no workflow named "nope". Known: direct, design, product, research'),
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
    const resolved = launches(resolveWorkflow(settings, "design", "mixed"));
    expect(resolved.tdd).toEqual({ harness: "claude", model: "claude-model", effort: "high", permissions: "plan" });
    expect(resolved.research).toEqual({
      harness: "codex",
      model: "codex-model",
      effort: "medium",
      permissions: "read-only",
    });
    expect(launches(resolveWorkflow(settings, "design", "default")).pr).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
  });

  test("a code step has no launch", () => {
    const worktree = resolveWorkflow(load(), "design", "default").steps.find((s) => s.name === "worktree");
    expect(worktree).toEqual({ name: "worktree", step: { title: "the worktree", code: "worktree" } });
  });

  test("a profile the settings do not define is every session step's problem", () => {
    const resolved = resolveWorkflow(load(), "direct", "nope");
    const unknown = 'no profile named "nope". Known: default, codex';
    expect(resolved.unknownProfile).toBe(unknown);
    expect(resolved.steps.map((s) => s.problem)).toEqual([unknown, undefined, unknown, unknown, unknown]);
    expect(resolved.steps.every((s) => s.launch === undefined)).toBe(true);
  });

  test("a harness other than claude or codex is that step's problem", () => {
    const settings = load('profiles:\n  odd:\n    "*": { harness: gemini }\n');
    const tdd = resolveWorkflow(settings, "design", "odd").steps.find((s) => s.name === "tdd");
    expect(tdd?.problem).toBe('profile "odd", step "tdd": harness must be claude or codex, not "gemini"');
    expect(tdd?.launch).toBeUndefined();
  });
});
