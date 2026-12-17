import { previewLaunch, printFacts } from "./facts";
import { checkTarget } from "./record";
import { type LaunchSettings, profileNamed, type ResolvedStep, type Settings, type SettingsSources } from "./settings";

interface Inspection {
  settings: Settings;
  sources?: SettingsSources;
}

function byName<T>(entries: Record<string, T>, describe: (name: string, value: T) => unknown) {
  return Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, describe(name, value)]));
}

function fields({ source }: SettingsSources, value: object, ...path: string[]) {
  return Object.fromEntries(Object.keys(value).map((key) => [key, source(...path, key)]));
}

function profileSources(sources: SettingsSources, name: string, profile: Settings["profiles"][string]) {
  const path = ["profiles", name];
  return {
    harness: sources.source(...path, "harness"),
    "harness-defaults": byName(profile["harness-defaults"], (harness, values) =>
      fields(sources, values, ...path, "harness-defaults", harness),
    ),
    ...(profile.reviewer && { reviewer: fields(sources, profile.reviewer, ...path, "reviewer") }),
    steps: byName(profile.steps, (step, { reviewer, ...launch }) => ({
      ...fields(sources, launch, ...path, "steps", step),
      ...(reviewer && { reviewer: fields(sources, reviewer, ...path, "steps", step, "reviewer") }),
    })),
  };
}

export function printSettings({ settings, sources }: Inspection) {
  if (!sources) printFacts(settings);
  else
    printFacts({
      ...settings,
      files: sources.files,
      sources: {
        defaults: fields(sources, settings.defaults, "defaults"),
        workflows: fields(sources, settings.workflows, "workflows"),
        steps: byName(settings.steps, (name, step) => fields(sources, step, "steps", name)),
        profiles: byName(settings.profiles, (name, profile) => profileSources(sources, name, profile)),
      },
    });
  return 0;
}

export function printProfile({ settings, sources }: Inspection, named?: string) {
  const profile = named ?? settings.defaults.profile;
  const definition = profileNamed(settings, profile);
  printFacts({
    profile,
    ...definition,
    ...(sources && {
      files: sources.files,
      sources: {
        profile: named === undefined ? sources.source("defaults", "profile") : "command line",
        ...profileSources(sources, profile, definition),
      },
    }),
  });
  return 0;
}

function launchFacts({ harness, subagents, ...settings }: LaunchSettings) {
  return { harness, ...settings, ...(harness === "claude" && subagents && { subagents }) };
}

function stepFacts(resolved: ResolvedStep, profile: string, sources?: SettingsSources) {
  const { name, step } = resolved;
  const details = Object.fromEntries(
    Object.entries(step).filter(([key]) =>
      ["code", "skill", "mode", "in", "produces", "phases", "confirm"].includes(key),
    ),
  );
  const launch = resolved.launch && launchFacts(resolved.launch);
  const { reviewer } = resolved;
  const problem = resolved.problem ?? previewLaunch(resolved, "")?.launchProblem;
  return {
    step: name,
    ...details,
    ...(launch && { launch }),
    ...(reviewer && { reviewer }),
    ...(problem && { problem }),
    ...(sources && {
      sources: {
        ...fields(sources, details, "steps", name),
        ...(launch && { launch: sources.launch(profile, name, launch) }),
        ...(reviewer && { reviewer: sources.reviewer(profile, name) }),
      },
    }),
  };
}

export function printWorkflow(inspection: Inspection, named?: string, selected?: string) {
  const { settings, sources } = inspection;
  const { workflow, profile, steps } = checkTarget(settings, {
    workflow: named ?? settings.defaults.workflow,
    profile: selected ?? settings.defaults.profile,
  });
  printFacts({
    workflow,
    profile,
    description: settings.workflows[workflow]!.description,
    ...(sources && {
      files: sources.files,
      sources: {
        workflow: named === undefined ? sources.source("defaults", "workflow") : "command line",
        profile: selected === undefined ? sources.source("defaults", "profile") : "command line",
        description: sources.source("workflows", workflow),
        steps: sources.source("workflows", workflow),
      },
    }),
    steps: steps.map((step) => stepFacts(step, profile, sources)),
  });
  return 0;
}
