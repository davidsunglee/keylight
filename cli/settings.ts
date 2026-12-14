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

interface Profile {
  harness: Launch["harness"];
  "harness-defaults": Partial<Record<Launch["harness"], Omit<Launch, "harness">>>;
  steps: Record<string, Partial<Launch>>;
}

export interface Settings {
  defaults: { workflow: string; profile: string };
  workflows: Record<string, Workflow>;
  steps: Record<string, Step>;
  profiles: Record<string, Profile>;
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

function onlyKeys(data: Dict, keys: string[], where: string) {
  for (const key of Object.keys(data)) {
    if (!keys.includes(key)) throw new ConfigError(`${where}: unexpected "${key}". Expected: ${keys.join(", ")}`);
  }
}

function mergeEntries(base: Dict, over: Dict): Dict {
  const out: Dict = { ...base };
  for (const [name, value] of Object.entries(over)) {
    const prior = base[name];
    out[name] = isDict(value) && isDict(prior) ? { ...prior, ...value } : value;
  }
  return out;
}

function mergeLaunches(base: Profile | undefined, harness: string, steps: Dict): Dict {
  // A step can change harness through the profile even when this file never names the step.
  const inherited = { ...base?.steps };
  for (const [name, prior] of Object.entries(inherited)) {
    const override = steps[name] as Partial<Launch> | undefined;
    const before = prior.harness ?? base?.harness;
    const after = override?.harness ?? prior.harness ?? harness;
    if (before !== after) delete inherited[name];
  }
  return mergeEntries(inherited, steps);
}

function mergeProfile(base: Profile | undefined, data: unknown, where: string): Profile {
  if (!isDict(data)) throw new ConfigError(`${where} must hold settings`);
  onlyKeys(data, ["harness", "harness-defaults", "steps"], where);
  const harness = data.harness ?? base?.harness;
  if (typeof harness !== "string" || !harness) throw new ConfigError(`${where} needs a harness`);
  const defaults = section(data, "harness-defaults", where);
  onlyKeys(defaults, ["claude", "codex"], where);
  const steps = section(data, "steps", where);
  const fields = ["model", "effort", "permissions", "args", "subagents"];
  for (const [name, value] of Object.entries(defaults)) {
    if (!isDict(value)) throw new ConfigError(`${where}: "${name}" must hold launch settings`);
    onlyKeys(value, fields, `${where}, harness "${name}"`);
  }
  for (const [name, value] of Object.entries(steps)) {
    if (name === "*" || !isDict(value)) throw new ConfigError(`${where}: expected launch settings for a named step`);
    onlyKeys(value, ["harness", ...fields], `${where}, step "${name}"`);
  }

  return {
    harness,
    "harness-defaults": mergeEntries(base?.["harness-defaults"] ?? {}, defaults),
    steps: mergeLaunches(base, harness, steps),
  } as Profile;
}

interface SettingsFile {
  layer: "built-in" | "user" | "project";
  path: string;
  data: Dict;
}

function mergeSettings(base: Settings | undefined, { data, path }: SettingsFile): Settings {
  onlyKeys(data, ["defaults", "workflows", "steps", "profiles"], path);
  const defaults = section(data, "defaults", path);
  onlyKeys(defaults, ["workflow", "profile"], path);
  for (const [key, name] of Object.entries(defaults)) {
    if (typeof name !== "string") throw new ConfigError(`${path}: defaults.${key} must be a name`);
  }
  const profiles = { ...base?.profiles };
  for (const [name, entries] of Object.entries(section(data, "profiles", path))) {
    profiles[name] = mergeProfile(base?.profiles[name], entries, `${path}: profile "${name}"`);
  }
  return {
    defaults: { ...base?.defaults, ...defaults },
    workflows: { ...base?.workflows, ...section(data, "workflows", path) },
    steps: mergeEntries(base?.steps ?? {}, section(data, "steps", path)),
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
  const unknown = steps.find((step) => !Object.hasOwn(settings.steps, step));
  return unknown === undefined ? null : `workflow "${name}" names an unknown step "${unknown}"`;
}

/** Look up only fields that survived merging. A later file can explicitly repeat an earlier value. */
function sourceFile(files: SettingsFile[], keys: string[]): SettingsFile {
  return files.findLast(({ data }) => {
    let value: unknown = data;
    for (const key of keys) {
      if (!isDict(value) || !Object.hasOwn(value, key)) return false;
      value = value[key];
    }
    // An empty profile harness inherits the earlier harness in mergeProfile.
    return !(keys.length === 3 && keys[0] === "profiles" && keys[2] === "harness" && value == null);
  })!;
}

function assertSettingsValid(settings: Settings, files: SettingsFile[]) {
  const source = (...keys: string[]) => sourceFile(files, keys).path;
  for (const [name, workflow] of Object.entries(settings.workflows)) {
    const problem = workflowProblem(name, workflow, settings);
    if (problem) throw new ConfigError(`${source("workflows", name)}: ${problem}`);
  }
  for (const [name, step] of Object.entries(settings.steps)) {
    const problem = stepProblem(name, step);
    if (problem) throw new ConfigError(`${source("steps", name)}: ${problem}`);
  }
  workflowNamed(settings, settings.defaults.workflow);
  profileNamed(settings, settings.defaults.profile);
}

export interface SettingsSources {
  files: Record<string, string>;
  source(...path: string[]): string;
  launch(profile: string, step: string, launch: Launch): Record<string, string>;
}

function settingsSources(settings: Settings, files: SettingsFile[]): SettingsSources {
  const source = (...keys: string[]) => sourceFile(files, keys).layer;
  return {
    files: Object.fromEntries(files.map(({ layer, path }) => [layer, path])),
    source,
    launch(profile, step, launch) {
      const own = settings.profiles[profile]!.steps[step];
      const path = ["profiles", profile];
      const from = (key: string) => {
        if (key === "harness" && own?.harness == null) return source(...path, key);
        if (own && Object.hasOwn(own, key)) return source(...path, "steps", step, key);
        return source(...path, "harness-defaults", launch.harness, key);
      };
      return Object.fromEntries(Object.keys(launch).map((key) => [key, from(key)]));
    },
  };
}

export function readSettings(configDir: string, checkout?: string | null) {
  const files: SettingsFile[] = [];
  function add(layer: SettingsFile["layer"], path: string) {
    if (layer === "built-in" || existsSync(path)) files.push({ layer, path, data: readYaml(path) });
  }
  add("built-in", join(import.meta.dir, "config.yaml"));
  add("user", join(configDir, "config.yaml"));
  if (checkout) add("project", join(checkout, ".keylight", "config.yaml"));
  let settings = mergeSettings(undefined, files[0]!);
  for (const file of files.slice(1)) settings = mergeSettings(settings, file);
  assertSettingsValid(settings, files);
  return { settings, sources: () => settingsSources(settings, files) };
}

export function loadSettings(configDir: string, checkout?: string | null): Settings {
  return readSettings(configDir, checkout).settings;
}

function workflowNamed(settings: Settings, name: string): string[] {
  const workflow = Object.hasOwn(settings.workflows, name) ? settings.workflows[name] : undefined;
  if (!workflow)
    throw new ConfigError(`no workflow named "${name}". Known: ${Object.keys(settings.workflows).join(", ")}`);
  return workflow.steps;
}

/** Why `name` cannot be used as a profile, or null when the settings define it. */
function profileProblem(settings: Settings, name: string): string | null {
  if (Object.hasOwn(settings.profiles, name)) return null;
  return `no profile named "${name}". Known: ${Object.keys(settings.profiles).join(", ")}`;
}

export function profileNamed(settings: Settings, name: string): Profile {
  const problem = profileProblem(settings, name);
  if (problem) throw new ConfigError(problem);
  return settings.profiles[name]!;
}

function launchFor(profile: Profile, profileName: string, step: string): Launch | string {
  const own = profile.steps[step];
  const harness = own?.harness ?? profile.harness;
  if (harness !== "claude" && harness !== "codex") {
    return `profile "${profileName}", step "${step}": harness must be claude or codex, not "${harness}"`;
  }
  return { ...profile["harness-defaults"][harness], ...own, harness };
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
  const entries = Object.hasOwn(settings.profiles, profile) ? settings.profiles[profile] : undefined;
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
