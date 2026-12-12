import { basename, sep } from "node:path";
import { BUILT_IN_KINDS, builtInKind, type DocumentKind, documentParser } from "../core/documents";
import { type Entry, list } from "./root";

const KINDS = BUILT_IN_KINDS.map(({ kind }) => kind);
export const docKind = documentParser(KINDS);

export interface Task {
  rel: string;
  name: string;
  /** The project folder holding the task, or "" for a task directly under the root. */
  project: string;
  mtime: number;
  chips: Map<DocumentKind, Entry>;
  other: number;
  search: string;
}

/**
 * Every task, newest first. A child of the root that directly holds documents is a task with no project; any other
 * child is a project, and each of its children that directly holds documents is one of its tasks.
 */
export function scanTasks(root: string): Task[] {
  const tasks: Task[] = [];
  for (const child of list(root, root)) {
    if (child.kind !== "dir") continue;
    const entries = list(root, child.abs);
    const task = taskFrom(child, "", entries);
    if (task) tasks.push(task);
    else tasks.push(...projectTasks(root, child, entries));
  }
  return byRecency(tasks);
}

/** The tasks among a project's `entries`. */
function projectTasks(root: string, project: Entry, entries: Entry[]): Task[] {
  const tasks: Task[] = [];
  for (const child of entries) {
    const task = child.kind === "dir" ? taskFrom(child, project.name, list(root, child.abs)) : null;
    if (task) tasks.push(task);
  }
  return tasks;
}

/**
 * The tasks of the project `dir` names, newest first, or null when it is not a project: not one folder below the
 * root, or a task.
 */
export function projectAt(root: string, dir: Entry, entries: Entry[]): Task[] | null {
  if (!dir.rel || dir.rel.includes(sep)) return null;
  return entries.some((e) => e.kind === "doc") ? null : byRecency(projectTasks(root, dir, entries));
}

function byRecency(tasks: Task[]): Task[] {
  return tasks.sort((a, b) => b.mtime - a.mtime);
}

/** The task `dir` holds, given its `entries`, or null when it directly holds no documents. */
function taskFrom(dir: Entry, project: string, entries: Entry[]): Task | null {
  const files = entries.filter((e) => e.kind !== "dir");
  if (!files.some((f) => f.kind === "doc")) return null;
  const chips = new Map<DocumentKind, Entry>();
  let other = 0;
  let slug: string | undefined;
  // Listings arrive in numeric name order, so the last file of each kind wins.
  for (const file of files) {
    const doc = docKind(file.name);
    slug ||= doc?.slug;
    const kind = doc && builtInKind(doc.kind);
    if (kind && !kind.folder) chips.set(kind, file);
    else other++;
  }
  const name = (isId(dir.name) && slug) || dir.name;
  return {
    rel: dir.rel,
    name,
    project,
    mtime: Math.max(...files.map((f) => f.mtime)),
    chips,
    other,
    search: [name, project, dir.rel].join(" ").toLowerCase(),
  };
}

const isId = (name: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name);

/** Directories named by ID get a readable name from the first numbered document with a slug. */
export function readableName(dir: string, entries: Entry[]): string | undefined {
  if (!isId(basename(dir))) return undefined;
  return entries.map((e) => docKind(e.name)?.slug).find(Boolean);
}
