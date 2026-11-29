import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILT_IN_KINDS } from "../../core/documents";
import { findDocument } from "../documents";
import { loadSettings, type Settings } from "../settings";
import { tempDir } from "./support";

const builtIn = loadSettings(join(import.meta.dir, "no-such-config"));

describe("document kinds", () => {
  test("every kind the built-in steps produce or track is a built-in kind", () => {
    const named = Object.values(builtIn.steps).flatMap((step) => [step.produces, step.phases].filter(Boolean));
    const known = BUILT_IN_KINDS.map(({ kind }) => kind);
    expect(named.filter((kind) => !known.includes(kind as string))).toEqual([]);
  });

  test("a kind only a step of the user's settings produces is found too", () => {
    using folder = tempDir();
    writeFileSync(join(folder.path, "04-notes-retry.md"), "");
    const own: Settings = {
      ...builtIn,
      steps: { ...builtIn.steps, notes: { skill: "mine", mode: "headless", produces: "notes" } },
    };
    expect(findDocument(folder.path, "notes", builtIn)).toBeNull();
    expect(findDocument(folder.path, "notes", own)).toBe("04-notes-retry.md");
  });
});

describe("findDocument", () => {
  test("looks for a kind kept in its own folder in that folder", () => {
    using folder = tempDir();
    expect(findDocument(folder.path, "review-prompt", builtIn)).toBeNull();
    mkdirSync(join(folder.path, "review-prompts"));
    writeFileSync(join(folder.path, "review-prompts", "02-review-prompt-b.md"), "");
    writeFileSync(join(folder.path, "03-review-prompt-top.md"), "");
    expect(findDocument(folder.path, "review-prompt", builtIn)).toBe(join("review-prompts", "02-review-prompt-b.md"));
    expect(findDocument(folder.path, "tdd", builtIn)).toBeNull();
  });
});
