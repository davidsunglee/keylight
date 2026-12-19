import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "../errors";
import {
  loadSettings,
  modelAndEffort,
  type ResolvedWorkflow,
  resolveStep,
  resolveWorkflow,
  stepRoles,
} from "../settings";
import { tempDir } from "./support";

/** Loads the built-in settings under `yaml` as the user's file. */
function load(yaml?: string, project?: string) {
  using config = tempDir();
  if (yaml !== undefined) writeFileSync(join(config.path, "config.yaml"), yaml);
  if (project !== undefined) {
    mkdirSync(join(config.path, ".keylight"));
    writeFileSync(join(config.path, ".keylight", "config.yaml"), project);
  }
  return loadSettings(config.path, config.path);
}

/** The ConfigError message loading `yaml` throws, with the temporary directory written as <config>. */
function problem(yaml: string): string {
  using config = tempDir();
  writeFileSync(join(config.path, "config.yaml"), yaml);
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
    expect(settings.defaults.workflow).toBe("design");
    expect(settings.defaults.profile).toBe("claude");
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

  test("the direct workflow reviews inside its implementation, and a workflow naming the former review step needs its own definition", () => {
    const settings = load();
    expect(settings.workflows.direct?.steps).toEqual(["grill", "worktree", "implement-decisions", "pr"]);
    expect(settings.steps.review).toBeUndefined();
    expect(settings.steps["implement-outline"]?.phases).toBe("structure-outline");
    const legacy =
      "workflows:\n  mine: { description: Mine., steps: [grill, worktree, implement-decisions, review, pr] }\n";
    expect(problem(legacy)).toBe('<config>/config.yaml: workflow "mine" names an unknown step "review"');
    const defined = load(`${legacy}steps:\n  review: { skill: kl:review-loop, mode: headless, in: worktree }\n`);
    expect(defined.workflows.mine?.steps).toContain("review");
  });

  test("the user's file adds and replaces settings, one step field and one profile entry at a time", () => {
    const settings = load(
      [
        "defaults: { workflow: mine, profile: fast }",
        "workflows:",
        "  mine: { description: Mine., steps: [tdd, pr] }",
        "  direct:",
        "    description: Only the grilling.",
        "    steps: [grill]",
        "steps:",
        "  tdd: { mode: headless }",
        "  extra: { skill: kl:extra, mode: headless }",
        "profiles:",
        "  claude:",
        "    harness-defaults:",
        "      claude: { model: sonnet }",
        "  fast:",
        "    harness: codex",
        "",
      ].join("\n"),
    );
    expect(settings.defaults.workflow).toBe("mine");
    expect(settings.defaults.profile).toBe("fast");
    expect(settings.workflows.mine).toEqual({ description: "Mine.", steps: ["tdd", "pr"] });
    expect(settings.workflows.direct).toEqual({ description: "Only the grilling.", steps: ["grill"] });
    expect(settings.workflows.design?.steps).toHaveLength(7);
    expect(settings.steps.tdd).toEqual({
      title: "the technical design",
      skill: "kl:create-tdd",
      mode: "headless",
      produces: "tdd",
    });
    expect(settings.steps.extra).toEqual({ skill: "kl:extra", mode: "headless" });
    expect(settings.profiles.claude?.["harness-defaults"].claude).toEqual({ model: "sonnet", effort: "high" });
    expect(settings.profiles.fast?.harness).toBe("codex");
  });

  test("project fields override personal fields, while a step still wins over its harness defaults", () => {
    const settings = load(
      `defaults: { workflow: direct, profile: claude }
workflows:
  short: { description: Personal., steps: [grill] }
steps:
  grill: { title: Decide, mode: headless }
profiles:
  codex:
    harness-defaults:
      codex: { effort: low, args: [--old] }
    steps:
      grill: { model: custom, effort: medium }
`,
      `defaults: { profile: codex }
workflows:
  short: { description: Project., steps: [research] }
steps:
  grill: { mode: interactive }
profiles:
  codex:
    harness-defaults:
      codex: { effort: high, args: [--new] }
    steps:
      grill: { model: project }
`,
    );
    expect(settings.defaults).toEqual({ workflow: "direct", profile: "codex" });
    expect(settings.workflows.short).toEqual({ description: "Project.", steps: ["research"] });
    expect(settings.steps.grill).toMatchObject({ title: "Decide", mode: "interactive", skill: "grilling" });
    expect(resolveStep(settings, "grill", "codex").launch).toEqual({
      harness: "codex",
      model: "project",
      effort: "medium",
      args: ["--new"],
    });
    expect(resolveStep(settings, "pr", "codex").launch).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      args: ["--new"],
    });
  });

  test("switching a step's harness drops all inherited launch fields and keeps the new overrides", () => {
    const settings = load(
      `profiles:
  claude:
    steps:
      tdd: { effort: low, permissions: plan, args: [--old], subagents: { model: haiku } }
`,
      `profiles:
  claude:
    steps:
      tdd: { harness: codex, effort: medium }
      research: { harness: codex }
      structure-outline: { harness: claude }
`,
    );
    const sol = { harness: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
    expect(resolveStep(settings, "tdd", "claude").launch).toEqual({ ...sol, effort: "medium" });
    expect(resolveStep(settings, "research", "claude").launch).toEqual(sol);
    expect(resolveStep(settings, "structure-outline", "claude").launch).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
  });

  test("changing a profile's harness resets only steps whose effective harness changes", () => {
    const settings = load(
      `profiles:
  claude:
    steps:
      structure-outline: { effort: medium }
      grill: { harness: claude }
`,
      `profiles:
  claude:
    harness: codex
    steps:
      prd: { harness: claude }
`,
    );
    const sol = { harness: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
    for (const name of ["tdd", "research"]) expect(resolveStep(settings, name, "claude").launch).toEqual(sol);
    expect(resolveStep(settings, "structure-outline", "claude").launch).toEqual({ ...sol, effort: "medium" });
    for (const name of ["grill", "prd"]) {
      expect(resolveStep(settings, name, "claude").launch).toEqual({
        harness: "claude",
        model: "fable",
        effort: "high",
      });
    }
  });

  test("each reviewer field comes from the step, then the profile, then the reviewer harness's defaults", () => {
    const settings = load(
      `profiles:
  claude:
    reviewer: { effort: medium }
    harness-defaults:
      codex: { model: gpt-6.1-terra, effort: low }
    steps:
      implement-decisions: { reviewer: { model: gpt-6.2-sol } }
`,
    );
    expect(resolveStep(settings, "implement-outline", "claude").reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
    });
    expect(resolveStep(settings, "implement-decisions", "claude").reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
    });
    expect(resolveStep(load(), "implement-outline", "codex").reviewer).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
  });

  test("a reviewer changing harness keeps none of its inherited fields, and the implementing harness never moves it", () => {
    const settings = load(
      `profiles:
  claude:
    harness: codex
    reviewer: { harness: claude }
    steps:
      implement-decisions: { harness: claude, reviewer: { harness: codex } }
`,
    );
    const outline = resolveStep(settings, "implement-outline", "claude");
    expect(outline.launch?.harness).toBe("codex");
    expect(outline.reviewer).toEqual({ harness: "claude", model: "opus", effort: "high" });
    expect(resolveStep(settings, "implement-decisions", "claude").reviewer).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
    });
  });

  test("only implementation steps review, under the policy their skill names", () => {
    const settings = load();
    expect(resolveStep(settings, "implement-outline", "claude").reviewPolicy).toBe("outline");
    expect(resolveStep(settings, "implement-decisions", "claude").reviewPolicy).toBe("direct");
    const tdd = resolveStep(settings, "tdd", "claude");
    expect(tdd.reviewPolicy).toBeUndefined();
    expect(tdd.reviewer).toBeUndefined();
  });

  test("a reviewer on another harness than claude or codex is the step's problem, and a malformed one the file's", () => {
    const odd = resolveStep(
      load("profiles:\n  claude:\n    reviewer: { harness: gemini }\n"),
      "implement-outline",
      "claude",
    );
    expect(odd.problem).toContain("the reviewer harness must be claude or codex");
    expect(odd.launch).toBeUndefined();
    expect(problem("profiles:\n  claude:\n    reviewer: codex\n")).toContain("reviewer");
    expect(problem("profiles:\n  claude:\n    reviewer: { args: [--x] }\n")).toContain("args");
  });

  test("rejects the flat profile syntax, wildcard entries and invalid harness defaults", () => {
    expect(problem("default: design")).toContain('unexpected "default"');
    expect(problem('profiles: { claude: { "*": { model: opus } } }')).toContain('unexpected "*"');
    expect(problem('profiles: { claude: { steps: { "*": {} } } }')).toContain("named step");
    expect(problem("profiles: { new: {} }")).toContain("needs a harness");
    expect(problem("profiles: { claude: { harness-defaults: { typo: {} } } }")).toContain('unexpected "typo"');
    expect(problem("profiles: { claude: { harness-defaults: { claude: opus } } }")).toContain("launch settings");
    expect(problem("profiles: { claude: { steps: { pr: { typo: high } } } }")).toContain('unexpected "typo"');
    expect(() => load("", "workflows: [")).toThrow(".keylight/config.yaml");
  });

  test("a valid project file leaves an invalid personal workflow attributed to its own file", () => {
    using config = tempDir();
    mkdirSync(join(config.path, ".keylight"));
    const personal = join(config.path, "config.yaml");
    writeFileSync(personal, "workflows: { missing: { description: Missing., steps: [unknown] } }");
    writeFileSync(join(config.path, ".keylight", "config.yaml"), "defaults: { profile: codex }");
    expect(() => loadSettings(config.path, config.path)).toThrow(`${personal}: workflow "missing"`);
  });

  test("each malformed setting names the file and what is wrong", () => {
    expect(problem("[1, 2]\n")).toBe('<config>/config.yaml: expected settings as "key: value" lines');
    expect(problem("defaults: { profile: [codex] }")).toContain("defaults.profile must be a name");
    expect(problem("steps: [a]\n")).toBe('<config>/config.yaml: "steps" must hold named entries');
    expect(problem("profiles:\n  fast: [a]\n")).toBe('<config>/config.yaml: profile "fast" must hold settings');
    expect(problem("workflows:\n  mine: { description: Mine., steps: [] }\n")).toBe(
      '<config>/config.yaml: workflow "mine" must list its steps',
    );
    expect(problem("workflows:\n  mine: { description: Mine., steps: tdd }\n")).toBe(
      '<config>/config.yaml: workflow "mine" must list its steps',
    );
    expect(problem("workflows:\n  mine: { description: Mine., steps: [tdd, nope] }\n")).toBe(
      '<config>/config.yaml: workflow "mine" names an unknown step "nope"',
    );
    expect(problem("steps:\n  odd: 3\n")).toBe('<config>/config.yaml: step "odd" must hold settings');
    expect(problem("steps:\n  odd: { mode: headless }\n")).toBe(
      '<config>/config.yaml: step "odd" needs either "skill" or "code"',
    );
    expect(problem("steps:\n  tdd: { code: worktree }\n")).toBe(
      '<config>/config.yaml: step "tdd" needs either "skill" or "code"',
    );
    expect(problem("steps:\n  odd: { code: deploy }\n")).toBe(
      '<config>/config.yaml: step "odd": the only code step is "code: worktree"',
    );
    expect(problem("steps:\n  odd: { skill: kl:odd }\n")).toBe(
      '<config>/config.yaml: step "odd" needs "mode: headless" or "mode: interactive"',
    );
    expect(problem("defaults: { workflow: nope }\n")).toBe(
      'no workflow named "nope". Known: direct, design, product, research',
    );
    expect(problem("defaults: { profile: nope }\n")).toBe('no profile named "nope". Known: claude, codex');
  });

  test("a workflow written as a list of steps, or without a description, shows the form to write it in", () => {
    expect(problem("workflows:\n  mine: [tdd, review]\n")).toBe(
      '<config>/config.yaml: workflow "mine" is a list of steps, and needs a description beside them. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [tdd, review]",
    );
    expect(problem("workflows:\n  mine: { steps: [tdd] }\n")).toBe(
      '<config>/config.yaml: workflow "mine" needs a description of when it fits. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [tdd]",
    );
    expect(problem('workflows:\n  mine: { description: " ", steps: [tdd] }\n')).toStartWith(
      '<config>/config.yaml: workflow "mine" needs a description of when it fits.',
    );
    expect(problem("workflows:\n  mine: tdd\n")).toBe(
      '<config>/config.yaml: workflow "mine" must hold a description and its steps. Write it as:\n' +
        "  mine:\n    description: <when this workflow fits>\n    steps: [<step>, <step>]",
    );
  });

  test("checks the settings before the steps, and the steps before the defaults", () => {
    expect(
      problem(
        "defaults: { workflow: nope }\nworkflows:\n  mine: { description: Mine., steps: [nope] }\nsteps:\n  odd: 3\n",
      ),
    ).toBe('<config>/config.yaml: workflow "mine" names an unknown step "nope"');
    expect(problem("defaults: { workflow: nope }\nsteps:\n  odd: 3\n")).toBe(
      '<config>/config.yaml: step "odd" must hold settings',
    );
  });

  test("a file that is not YAML is reported with the parser's reason", () => {
    expect(problem("workflows: [\n")).toStartWith("<config>/config.yaml: ");
  });
});

describe("resolveWorkflow", () => {
  const launches = (resolved: ResolvedWorkflow) => Object.fromEntries(resolved.steps.map((s) => [s.name, s.launch]));

  test("the claude profile launches both research steps with Sonnet subagents and the outline in Codex", () => {
    const settings = load();
    const claude = { harness: "claude", model: "opus", effort: "high" } as const;
    const research = { ...claude, subagents: { model: "sonnet", effort: "high" } };
    const fable = { ...claude, model: "fable" };
    expect(launches(resolveWorkflow(settings, "product", "claude"))).toEqual({
      "research-questions": research,
      research,
      prd: fable,
      tdd: fable,
      "structure-outline": { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      worktree: undefined,
      "implement-outline": claude,
      pr: claude,
    });
    expect(launches(resolveWorkflow(settings, "direct", "claude"))).toEqual({
      grill: fable,
      worktree: undefined,
      "implement-decisions": claude,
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
      pr: sol,
    });
  });

  test("a workflow's steps in order, or the known names", () => {
    const settings = load();
    expect(resolveWorkflow(settings, "direct", "claude").steps.map((s) => s.name)).toEqual([
      "grill",
      "worktree",
      "implement-decisions",
      "pr",
    ]);
    expect(() => resolveWorkflow(settings, "nope", "claude")).toThrow(
      new ConfigError('no workflow named "nope". Known: direct, design, product, research'),
    );
  });

  test("the step's own entry wins over the defaults for its selected harness", () => {
    const settings = load(
      [
        "profiles:",
        "  mixed:",
        "    harness: codex",
        "    harness-defaults:",
        "      codex: { model: codex-model, effort: low, permissions: read-only }",
        "      claude: { model: claude-model, effort: high }",
        "    steps:",
        "      tdd: { harness: claude, permissions: plan }",
        "      research: { effort: medium }",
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
    expect(launches(resolveWorkflow(settings, "design", "claude")).pr).toEqual({
      harness: "claude",
      model: "opus",
      effort: "high",
    });
  });

  test("a code step has no launch", () => {
    const worktree = resolveWorkflow(load(), "design", "claude").steps.find((s) => s.name === "worktree");
    expect(worktree).toEqual({ name: "worktree", step: { title: "the worktree", code: "worktree" } });
  });

  test("a profile the settings do not define is every session step's problem", () => {
    const resolved = resolveWorkflow(load(), "direct", "nope");
    const unknown = 'no profile named "nope". Known: claude, codex';
    expect(resolved.unknownProfile).toBe(unknown);
    expect(resolved.steps.map((s) => s.problem)).toEqual([unknown, undefined, unknown, unknown]);
    expect(resolved.steps.every((s) => s.launch === undefined)).toBe(true);
  });

  test("a harness other than claude or codex is that step's problem", () => {
    const settings = load("profiles:\n  odd:\n    harness: gemini\n");
    const tdd = resolveWorkflow(settings, "design", "odd").steps.find((s) => s.name === "tdd");
    expect(tdd?.problem).toBe('profile "odd", step "tdd": harness must be claude or codex, not "gemini"');
    expect(tdd?.launch).toBeUndefined();
  });
});

describe("stepRoles", () => {
  test("an implementation step has a reviewer and a remediator, and an outline implementation an implementer", () => {
    const settings = load();
    expect(stepRoles(resolveStep(settings, "implement-outline", "claude"))).toEqual([
      { role: "implementer", settings: { harness: "claude", model: "opus", effort: "high" } },
      { role: "reviewer", settings: { harness: "codex", model: "gpt-6.1-sol", effort: "high" } },
      { role: "remediator", settings: { harness: "claude", model: "opus", effort: "high" } },
    ]);
    expect(stepRoles(resolveStep(settings, "implement-decisions", "codex")).map(({ role }) => role)).toEqual([
      "reviewer",
      "remediator",
    ]);
    expect(stepRoles(resolveStep(settings, "tdd", "claude"))).toEqual([]);
    expect(stepRoles(resolveStep(settings, "worktree", "claude"))).toEqual([]);
  });

  test("subagents take what the profile sets, on Claude Code only, and the session's model and effort otherwise", () => {
    const settings = load(`
profiles:
  claude:
    steps:
      research: { effort: low, subagents: { model: sonnet } }
      research-questions: { subagents: { effort: medium } }
      implement-outline: { subagents: { model: opus } }
      pr: { harness: codex, subagents: { model: sonnet } }
      grill: { subagents: {} }
`);
    const roles = (step: string) => stepRoles(resolveStep(settings, step, "claude"));
    expect(roles("research")).toEqual([{ role: "subagents", settings: { harness: "claude", model: "sonnet" } }]);
    expect(roles("research-questions")).toEqual([
      { role: "subagents", settings: { harness: "claude", model: "opus", effort: "medium" } },
    ]);
    expect(roles("implement-outline").at(-1)).toEqual({
      role: "remediator",
      settings: { harness: "claude", model: "opus", effort: "high" },
    });
    expect(roles("pr")).toEqual([]);
    expect(roles("grill")).toEqual([]);
  });

  test("a reviewer the profile leaves unset has no settings, and a step that cannot launch has no roles", () => {
    const settings = load("profiles:\n  bare:\n    harness: claude\n    steps:\n      tdd: { harness: other }\n");
    expect(stepRoles(resolveStep(settings, "implement-decisions", "bare"))).toEqual([
      { role: "reviewer" },
      { role: "remediator", settings: { harness: "claude" } },
    ]);
    expect(stepRoles(resolveStep(settings, "tdd", "bare"))).toEqual([]);
  });

  test("modelAndEffort joins whichever of the two are set", () => {
    expect(modelAndEffort({ model: "opus", effort: "high" })).toBe("opus · high");
    expect(modelAndEffort({ effort: "low" })).toBe("low");
    expect(modelAndEffort({})).toBe("");
  });
});
