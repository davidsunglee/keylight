import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILT_IN_KINDS } from "../../core/documents";
import { documentsIn } from "../documents";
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
    expect(documentsIn(folder.path, builtIn)("notes")).toBeNull();
    expect(documentsIn(folder.path, own)("notes")).toBe("04-notes-retry.md");
  });
});

describe("documentsIn", () => {
  test("a new read sees documents added since the previous operation", () => {
    using folder = tempDir();
    writeFileSync(join(folder.path, "01-research-initial.md"), "");
    const find = documentsIn(folder.path, builtIn);
    expect(find("research")).toBe("01-research-initial.md");
    writeFileSync(join(folder.path, "02-research-questions-new.md"), "");
    expect(find("research-questions")).toBeNull();
    expect(documentsIn(folder.path, builtIn)("research-questions")).toBe("02-research-questions-new.md");
  });

  test("looks for a kind kept in its own folder in that folder", () => {
    using folder = tempDir();
    expect(documentsIn(folder.path, builtIn)("review-prompt")).toBeNull();
    mkdirSync(join(folder.path, "reviews"));
    writeFileSync(join(folder.path, "reviews", "02-review-prompt-b.md"), "");
    writeFileSync(join(folder.path, "03-review-prompt-top.md"), "");
    expect(documentsIn(folder.path, builtIn)("review-prompt")).toBe(join("reviews", "02-review-prompt-b.md"));
    expect(documentsIn(folder.path, builtIn)("tdd")).toBeNull();
  });
});
