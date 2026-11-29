// A task folder's documents, read from disk.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BUILT_IN_KINDS, builtInKind, newestDocument } from "../core/documents";
import type { Settings } from "./settings";

/** The built-in document kinds, and any other kind a step of the settings produces or tracks. */
function documentKinds(settings: Settings): string[] {
  const kinds = new Set(BUILT_IN_KINDS.map(({ kind }) => kind));
  for (const step of Object.values(settings.steps)) {
    if (step.produces) kinds.add(step.produces);
    if (step.phases) kinds.add(step.phases);
  }
  return [...kinds];
}

/** The newest document of `kind` in the task folder, as a path inside it, or null when there is none. */
export function findDocument(folder: string, kind: string, settings: Settings): string | null {
  const inner = builtInKind(kind)?.folder?.name;
  const dir = inner ? join(folder, inner) : folder;
  if (!existsSync(dir)) return null;
  const name = newestDocument(readdirSync(dir), kind, documentKinds(settings));
  return name && (inner ? join(inner, name) : name);
}
