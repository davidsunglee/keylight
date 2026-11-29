// Settings: the workflows, steps and profiles that say what `keylight run`
// executes and how each session is launched. Built-in definitions live in
// workflows.yaml beside this file; <config>/workflows.yaml overrides them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

export interface Launch {
  harness: "claude" | "codex";
  model?: string;
  effort?: string;
  permissions?: string;
  args?: string[];
  /** Model and effort for the sub-agents the step's session dispatches. Claude Code only. */
  subagents?: { model?: string; effort?: string };
}

export interface Settings {
  default: string;
  profile: string;
  workflows: Record<string, string[]>;
  steps: Record<string, Step>;
  profiles: Record<string, Record<string, Partial<Launch>>>;
}

export class ConfigError extends Error {}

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

/** Throws a ConfigError naming `where` for the first workflow, then step, that is wrong, then checks the defaults. */
function assertSettingsValid(settings: Settings, where: string) {
  for (const [name, steps] of Object.entries(settings.workflows)) {
    if (!Array.isArray(steps) || !steps.length)
      throw new ConfigError(`${where}: workflow "${name}" must list its steps`);
    const unknown = steps.find((step) => !settings.steps[step]);
    if (unknown !== undefined) throw new ConfigError(`${where}: workflow "${name}" names an unknown step "${unknown}"`);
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
  const steps = settings.workflows[name];
  if (!steps)
    throw new ConfigError(`no workflow named "${name}". Known: ${Object.keys(settings.workflows).join(", ")}`);
  return steps;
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

/** Throws a ConfigError for a workflow the settings do not define; a profile's problems are returned per step. */
export function resolveWorkflow(settings: Settings, workflow: string, profile: string): ResolvedWorkflow {
  const unknownProfile = profileProblem(settings, profile) ?? undefined;
  const entries = settings.profiles[profile];
  const steps = workflowNamed(settings, workflow).map((name): ResolvedStep => {
    const step = settings.steps[name]!;
    if (!step.skill) return { name, step };
    if (!entries) return { name, step, problem: unknownProfile };
    const launch = launchFor(entries, profile, name);
    return typeof launch === "string" ? { name, step, problem: launch } : { name, step, launch };
  });
  return { workflow, profile, steps, ...(unknownProfile && { unknownProfile }) };
}

/** Every document kind a step produces, longest first, to tell `research` from `research-questions`. */
export function documentKinds(settings: Settings): string[] {
  const kinds = new Set<string>();
  for (const step of Object.values(settings.steps)) {
    if (step.produces) kinds.add(step.produces);
    if (step.phases) kinds.add(step.phases);
  }
  return [...kinds].sort((a, b) => b.length - a.length);
}
