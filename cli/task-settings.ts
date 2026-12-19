// The settings block: what a task runs on, in plain text narrow enough to read on a phone.

import { stepLaunchProblem } from "./facts";
import { modelAndEffort, type ResolvedStep, type ResolvedWorkflow, type RoleSettings, stepRoles } from "./settings";
import type { Seed } from "./start";

const WIDTH = 45;
const GAP = 2;
/** Where values start at the latest, so a long label leaves them room. */
const MAX_VALUE_COLUMN = 23;

type TaskIdentity = Pick<Seed, "task" | "ticket"> & { title?: string };

interface Row {
  label: string;
  value: string;
  /** Cut to fit with "…" instead of continuing on further lines. */
  cut?: true;
}

const graphemes = (text: string) => [...new Intl.Segmenter().segment(text)].map(({ segment }) => segment);
const columns = (text: string) => Bun.stringWidth(text);

/** `text` in pieces of at most `width` columns. */
function split(text: string, width: number): string[] {
  const pieces = [""];
  for (const grapheme of graphemes(text)) {
    const last = pieces.at(-1)!;
    if (last && columns(last + grapheme) > width) pieces.push(grapheme);
    else pieces[pieces.length - 1] = last + grapheme;
  }
  return pieces;
}

/** `text` in lines of at most `width` columns, broken after a space or a dash where it can be. */
function wrap(text: string, width: number): string[] {
  if (columns(text) <= width) return [text];
  const lines: string[] = [];
  let line = "";
  for (const token of text.split(/(?<=[ -])/).flatMap((token) => split(token, width))) {
    if (line && columns((line + token).trimEnd()) > width) {
      lines.push(line.trimEnd());
      line = token;
    } else line += token;
  }
  return [...lines, line.trimEnd()];
}

function cut(text: string, width: number): string {
  if (columns(text) <= width) return text;
  let kept = "";
  for (const grapheme of graphemes(text)) {
    if (columns(`${kept}${grapheme}…`) > width) break;
    kept += grapheme;
  }
  return `${kept.trimEnd()}…`;
}

/**
 * Rows with their values in one column, two past the longest label. A value
 * that would pass the width continues on lines of its own at that column, and
 * so does one whose label reaches it.
 */
function aligned(rows: Row[]): string[] {
  const column = Math.min(Math.max(...rows.map(({ label }) => columns(label))) + GAP, MAX_VALUE_COLUMN);
  const indent = " ".repeat(column);
  return rows.flatMap(({ label, value, cut: cutToFit }) => {
    const values = cutToFit ? [cut(value, WIDTH - column)] : wrap(value, WIDTH - column);
    const labels = wrap(label, WIDTH);
    const last = labels.at(-1)!;
    const continued = values.map((line) => indent + line);
    if (columns(last) + GAP > column) return [...labels, ...continued];
    return [...labels.slice(0, -1), last + " ".repeat(column - columns(last)) + values[0], ...continued.slice(1)];
  });
}

/** A role's model and effort, naming the harness's default for a model the settings leave out. */
const runsOn = ({ harness, model, effort }: RoleSettings) =>
  modelAndEffort({ model: model ?? `${harness} default`, effort });

function stepRows(resolved: ResolvedStep, folder: string, problems: Set<string>): Row[] {
  const { name, step, launch } = resolved;
  if (step.code) return [{ label: name, value: "code" }];
  const problem = stepLaunchProblem(resolved, folder);
  if (problem) problems.add(problem);
  if (problem || !launch) return [{ label: name, value: "cannot launch" }];
  const roles = stepRoles(resolved);
  return [
    { label: name, value: runsOn(launch) },
    ...roles.map(({ role, settings }, index) => ({
      label: `  ${index === roles.length - 1 ? "└" : "├"} ${role}`,
      value: settings ? runsOn(settings) : "unset in the profile",
    })),
  ];
}

/**
 * The settings block for a task: its name, its ticket or else its title, its
 * workflow and profile, then each step of the workflow with its roles, and the
 * full problem of each step that cannot launch.
 */
export function taskSettingsBlock(identity: TaskIdentity, workflow: ResolvedWorkflow, folder: string): string {
  const about: Row[] = identity.ticket
    ? [{ label: "ticket", value: identity.ticket }]
    : identity.title
      ? [{ label: "about", value: identity.title, cut: true }]
      : [];
  const header = [
    { label: "task", value: identity.task },
    ...about,
    { label: "workflow", value: workflow.workflow },
    { label: "profile", value: workflow.profile },
  ];
  const problems = new Set<string>();
  const steps = workflow.steps.flatMap((step) => stepRows(step, folder, problems));
  const lines = [...aligned(header), "", ...aligned(steps), ...(problems.size ? ["", ...problems] : [])];
  return `${lines.join("\n")}\n`;
}
