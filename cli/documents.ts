// A task folder's documents: found on disk, and carried over from one task's folder to another's.

import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { BUILT_IN_KINDS, builtInKind, documentParser, newestDocuments } from "../core/documents";
import { TaskError } from "./errors";
import type { ResolvedStep, Settings, Step } from "./settings";

/** The built-in document kinds, and any other kind a step of the settings produces or tracks. */
function documentKinds(settings: Settings): string[] {
  const kinds = new Set(BUILT_IN_KINDS.map(({ kind }) => kind));
  for (const step of Object.values(settings.steps)) {
    if (step.produces) kinds.add(step.produces);
    if (step.phases) kinds.add(step.phases);
  }
  return [...kinds];
}

/**
 * One operation's view. A later evidence check must see files written since
 * this one. `pending`, paths inside `folder`, are seen as if already written.
 */
export function documentsIn(folder: string, settings: Settings, pending: readonly string[] = []) {
  const parse = documentParser(documentKinds(settings));
  const directories = new Map<string, Map<string, string>>();
  return (kind: string) => {
    const inner = builtInKind(kind)?.folder?.name;
    const dir = inner ? join(folder, inner) : folder;
    let latest = directories.get(dir);
    if (!latest) {
      const written = existsSync(dir) ? readdirSync(dir) : [];
      const planned = pending.filter((path) => dirname(path) === (inner ?? ".")).map((path) => basename(path));
      latest = newestDocuments([...written, ...planned], parse);
      directories.set(dir, latest);
    }
    const name = latest.get(kind);
    return name ? (inner ? join(inner, name) : name) : null;
  };
}

export function stepDocument(step: Step, find: ReturnType<typeof documentsIn>) {
  const kind = step.produces ?? step.phases;
  return kind ? find(kind) : null;
}

/**
 * Where documents are carried from: a task's folder, and its steps in the
 * order they write their documents: its workflow's, with those it finished
 * under an earlier workflow where it finished them.
 */
export interface CarrySource {
  task: string;
  folder: string;
  steps: Pick<ResolvedStep, "name" | "step">[];
}

/**
 * The documents a new task carries over from `source`: the newest document of
 * each kind its steps produce, in their order, through the step that produces
 * `through`. Only steps before the worktree step count. Throws a TaskError
 * for a kind no such step produces, or a document `source` lacks.
 */
export function carriedDocuments(source: CarrySource, through: string, settings: Settings): string[] {
  const { steps, task } = source;
  const worktree = steps.findIndex(({ step }) => step.code === "worktree");
  const before = worktree === -1 ? steps : steps.slice(0, worktree);
  const last = before.findIndex(({ step }) => step.produces === through);
  if (last === -1) {
    const carriable = before.flatMap(({ step }) => step.produces ?? []);
    const after = steps.some(({ step }) => step.produces === through);
    throw new TaskError(
      `${after ? `${through} is written after ${task}'s worktree step, and only documents from before it can be carried` : `no step of ${task} writes a ${through} document`}. ` +
        `It can carry: ${carriable.join(", ") || "nothing"}.`,
    );
  }
  const find = documentsIn(source.folder, settings);
  const documents = before.slice(0, last + 1).flatMap(({ name, step }) => {
    if (!step.produces) return [];
    const document = find(step.produces);
    if (!document) throw new TaskError(`${task} has no ${step.produces} document, which its ${name} step writes.`);
    return [document];
  });
  // Two steps may write the same kind, and carry its one newest document.
  return [...new Set(documents)];
}

/** Refuses carrying `documents` into the task folder `to` when it already has one of them. */
export function checkCarryDestination(to: string, documents: string[]) {
  const present = documents.find((document) => existsSync(join(to, document)));
  if (present) throw new TaskError(`${present} could not be carried over: ${join(to, present)} already exists.`);
}

/**
 * Copies `documents`, paths inside the task folder `from`, to the same paths
 * in `to`, refusing one `to` already has. A failed copy removes those already
 * made, since a document in the folder counts its step done.
 */
export function copyDocuments(from: string, to: string, documents: string[]) {
  checkCarryDestination(to, documents);
  const copied: string[] = [];
  for (const document of documents) {
    try {
      mkdirSync(dirname(join(to, document)), { recursive: true });
      copyFileSync(join(from, document), join(to, document), constants.COPYFILE_EXCL);
      copied.push(document);
    } catch (err) {
      for (const made of copied) rmSync(join(to, made), { force: true });
      throw new TaskError(`${document} could not be carried over: ${(err as Error).message}`);
    }
  }
}
