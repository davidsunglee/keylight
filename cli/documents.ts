// The documents in a task folder: `NN-<kind>-<slug>.md`, or `<kind>.md`.

import { readdirSync } from "node:fs";
import { documentKinds, type Settings } from "./settings";

/** The newest document of a kind in the task folder, or null when there is none. */
export function findDocument(folder: string, kind: string, settings: Settings): string | null {
  const kinds = documentKinds(settings);
  const matches = readdirSync(folder)
    .filter((file) => {
      if (file === `${kind}.md`) return true;
      const rest = /^\d+-(.+)\.md$/.exec(file)?.[1];
      // `research-questions-x` is not a `research` document: the longest kind wins.
      return rest !== undefined && kinds.find((k) => rest.startsWith(`${k}-`)) === kind;
    })
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return matches.at(-1) ?? null;
}

export function phaseProgress(document: string): { total: number; done: number } {
  // A heading shown inside a code block is an example, not a phase.
  const text = document.replace(/^(`{3,}|~{3,}).*\n[\s\S]*?^\1.*$/gm, "");
  const headings = text.match(/^#{2,4}\s+(?:✅\s*)?Phase\s+\d+.*$/gm) ?? [];
  return { total: headings.length, done: headings.filter((h) => h.includes("✅")).length };
}
