// Settings: the workflows, steps and profiles that say what `keylight task run`
// executes and how each session is launched. Built-in definitions live in
// workflows.yaml beside this file; <config>/workflows.yaml overrides them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError } from "./errors";

export interface Step {
  /** How a question to the user names the step, e.g. "the technical design". Without one, the step's name. */
  title?: string;
  skill?: string;
  code?: "worktree";
  mode?: "headless" | "interactive";
  in?: "checkout" | "worktree";
  produces?: string;
  phases?: string;
  check?: string;
  prompt?: string;
  confirm?: boolean;
}

/** Whether the step, once its session ends or delivers, waits for the person's answer. */
export const asksPerson = (step: Step) => step.mode === "interactive" && step.confirm !== false;

export interface Launch {
  harness: "claude" | "codex";
  model?: string;
  effort?: string;
  permissions?: string;
  args?: string[];
  /** Model and effort for the sub-agents the step's session dispatches. Claude Code only. */
  subagents?: { model?: string; effort?: string };
}

/** A named workflow: when it fits, and its steps in order. */
export interface Workflow {
  description: string;
  steps: string[];
}

export interface Settings {
  default: string;
  profile: string;
  workflows: Record<string, Workflow>;
  steps: Record<string, Step>;
  profiles: Record<string, Record<string, Partial<Launch>>>;
}

/** The skills shipped with keylight, for prompts that point at one of their files. */
export const SKILLS_DIR = join(import.meta.dir, "..", "plugin", "skills");

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readYaml(path: string): Dict {
  let data: unknown;
  try {
    data = Bun.YAML.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`${path}: ${(err as Error).message}`);
  }
  if (data == null) return {};
  if (!isDict(data)) throw new ConfigError(`${path}: expected settings as "key: value" lines`);
  return data;
}

function section(data: Dict, key: string, path: string): Dict {
  const value = data[key];
  if (value == null) return {};
  if (!isDict(value)) throw new ConfigError(`${path}: "${key}" must hold named entries`);
  return value;
}

/** Merge named entries, and the fields inside an entry, so an override can change one field. */
function mergeEntries(base: Dict, over: Dict): Dict {
  const out: Dict = { ...base };
  for (const [name, value] of Object.entries(over)) {
    out[name] = isDict(value) && isDict(base[name]) ? { ...(base[name] as Dict), ...value } : value;
  }
  return out;
}

interface SettingsFile {
  data: Dict;
  path: string;
}

/** The user's settings over the built-in ones, field by field. Shape errors name the file they are in. */
function mergeSettings(base: SettingsFile, user: SettingsFile): Settings {
  const profiles = section(base.data, "profiles", base.path);
  for (const [name, entries] of Object.entries(section(user.data, "profiles", user.path))) {
    if (!isDict(entries)) throw new ConfigError(`${user.path}: profile "${name}" must map steps to settings`);
    profiles[name] = mergeEntries(isDict(profiles[name]) ? (profiles[name] as Dict) : {}, entries);
  }
  return {
    default: String(user.data.default ?? base.data.default),
    profile: String(user.data.profile ?? base.data.profile),
    workflows: { ...section(base.data, "workflows", base.path), ...section(user.data, "workflows", user.path) },
    steps: mergeEntries(section(base.data, "steps", base.path), section(user.data, "steps", user.path)),
    profiles,
  } as Settings;
}

function stepProblem(name: string, step: unknown): string | null {
  if (!isDict(step)) return `step "${name}" must hold settings`;
  if (!step.skill === !step.code) return `step "${name}" needs either "skill" or "code"`;
  if (step.code && step.code !== "worktree") return `step "${name}": the only code step is "code: worktree"`;
  if (step.skill && step.mode !== "headless" && step.mode !== "interactive") {
    return `step "${name}" needs "mode: headless" or "mode: interactive"`;
  }
  return null;
}

/** How a workflow is written, for a message about one written otherwise. */
function workflowForm(name: string, steps: unknown): string {
  const listed = Array.isArray(steps) && steps.length ? steps.join(", ") : "<step>, <step>";
  return `Write it as:\n  ${name}:\n    description: <when this workflow fits>\n    steps: [${listed}]`;
}

function workflowProblem(name: string, workflow: unknown, settings: Settings): string | null {
  if (Array.isArray(workflow))
    return `workflow "${name}" is a list of steps, and needs a description beside them. ${workflowForm(name, workflow)}`;
  if (!isDict(workflow)) return `workflow "${name}" must hold a description and its steps. ${workflowForm(name, [])}`;
  const { description, steps } = workflow;
  if (typeof description !== "string" || !description.trim())
    return `workflow "${name}" needs a description of when it fits. ${workflowForm(name, steps)}`;
  if (!Array.isArray(steps) || !steps.length) return `workflow "${name}" must list its steps`;
  const unknown = steps.find((step) => !settings.steps[step]);
  return unknown === undefined ? null : `workflow "${name}" names an unknown step "${unknown}"`;
}

/** Throws a ConfigError naming `where` for the first workflow, then step, that is wrong, then checks the defaults. */
function assertSettingsValid(settings: Settings, where: string) {
  for (const [name, workflow] of Object.entries(settings.workflows)) {
    const problem = workflowProblem(name, workflow, settings);
    if (problem) throw new ConfigError(`${where}: ${problem}`);
  }
  for (const [name, step] of Object.entries(settings.steps)) {
    const problem = stepProblem(name, step);
    if (problem) throw new ConfigError(`${where}: ${problem}`);
  }
  workflowNamed(settings, settings.default);
  const problem = profileProblem(settings, settings.profile);
  if (problem) throw new ConfigError(problem);
}

export function loadSettings(configDir: string): Settings {
  const basePath = join(import.meta.dir, "workflows.yaml");
  const userPath = join(configDir, "workflows.yaml");
  const hasUser = existsSync(userPath);
  const settings = mergeSettings(
    { data: readYaml(basePath), path: basePath },
    { data: hasUser ? readYaml(userPath) : {}, path: userPath },
  );
  assertSettingsValid(settings, hasUser ? userPath : basePath);
  return settings;
}

function workflowNamed(settings: Settings, name: string): string[] {
  const workflow = Object.hasOwn(settings.workflows, name) ? settings.workflows[name] : undefined;
  if (!workflow)
    throw new ConfigError(`no workflow named "${name}". Known: ${Object.keys(settings.workflows).join(", ")}`);
  return workflow.steps;
}

/** Why `name` cannot be used as a profile, or null when the settings define it. */
function profileProblem(settings: Settings, name: string): string | null {
  if (settings.profiles[name]) return null;
  return `no profile named "${name}". Known: ${Object.keys(settings.profiles).join(", ")}`;
}

function launchFor(profile: Record<string, Partial<Launch>>, profileName: string, step: string): Launch | string {
  const general = profile["*"] ?? {};
  const own = profile[step] ?? {};
  const harness = own.harness ?? general.harness ?? "claude";
  if (harness !== "claude" && harness !== "codex") {
    return `profile "${profileName}", step "${step}": harness must be claude or codex, not "${harness}"`;
  }
  // A harness's own defaults outrank "*": a model named for every step would be wrong for the other harness.
  return { ...general, ...profile[harness], ...own, harness };
}

export interface ResolvedStep {
  name: string;
  step: Step;
  /** How the step's session starts. Absent for a code step, and for a session step that cannot launch. */
  launch?: Launch;
  /** Why a session step cannot launch under the profile. */
  problem?: string;
}

/** A workflow's steps under one profile, in order. */
export interface ResolvedWorkflow {
  workflow: string;
  profile: string;
  steps: ResolvedStep[];
  /** Set when the settings define no such profile; every session step then carries it as its problem. */
  unknownProfile?: string;
}

/** A step the settings define, under one profile, whichever workflow it belongs to. */
export function resolveStep(settings: Settings, name: string, profile: string): ResolvedStep {
  const step = settings.steps[name]!;
  if (!step.skill) return { name, step };
  const entries = settings.profiles[profile];
  if (!entries) return { name, step, problem: profileProblem(settings, profile) ?? undefined };
  const launch = launchFor(entries, profile, name);
  return typeof launch === "string" ? { name, step, problem: launch } : { name, step, launch };
}

/** Throws a ConfigError for a workflow the settings do not define; a profile's problems are returned per step. */
export function resolveWorkflow(settings: Settings, workflow: string, profile: string): ResolvedWorkflow {
  const unknownProfile = profileProblem(settings, profile) ?? undefined;
  const steps = workflowNamed(settings, workflow).map((name) => resolveStep(settings, name, profile));
  return { workflow, profile, steps, ...(unknownProfile && { unknownProfile }) };
}
