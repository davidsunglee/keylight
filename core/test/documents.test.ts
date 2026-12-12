import { describe, expect, test } from "bun:test";
import { BUILT_IN_KINDS, documentParser, newestDocuments, nextDocumentName } from "../documents";

const KINDS = BUILT_IN_KINDS.map(({ kind }) => kind);

const parseDocumentName = documentParser(KINDS);

describe("documentParser", () => {
  test("a numbered document's kind and slug, the longest kind winning", () => {
    expect(parseDocumentName("01-research-questions-retry.md")).toEqual({
      kind: "research-questions",
      slug: "retry",
    });
    expect(parseDocumentName("02-research-retry-policy.md")).toEqual({ kind: "research", slug: "retry-policy" });
    expect(parseDocumentName("05-review-prompt-phase-2.md")).toEqual({ kind: "review-prompt", slug: "phase-2" });
  });

  test("a document named after its kind alone, with or without a number", () => {
    expect(parseDocumentName("pr-description.md")).toEqual({ kind: "pr-description", slug: "" });
    expect(parseDocumentName("03-tdd.md")).toEqual({ kind: "tdd", slug: "" });
  });

  test("anything else is not a document of a known kind", () => {
    for (const name of ["task.md", "03-plan-retry.md", "03-tdd-retry.html", "diagram-retry.html", "03-tdd-retry"]) {
      expect(parseDocumentName(name)).toBeNull();
    }
    expect(documentParser([...KINDS, "notes"])("04-notes-retry.md")).toEqual({ kind: "notes", slug: "retry" });
  });
});

describe("newestDocuments", () => {
  test("the highest-numbered document of the kind, by number rather than text", () => {
    const names = ["9-tdd-old.md", "10-tdd-new.md", "11-research-questions-x.md", "task.md"];
    const latest = newestDocuments(names, parseDocumentName);
    expect(latest.get("tdd")).toBe("10-tdd-new.md");
    expect(latest.has("research")).toBe(false);
  });
});

describe("nextDocumentName", () => {
  test("numbered one past the highest number, whatever its kind", () => {
    expect(nextDocumentName([], "tdd", "retry")).toBe("01-tdd-retry.md");
    expect(nextDocumentName(["01-research-x.md", "07-tdd-y.md", "task.md"], "tdd", "z")).toBe("08-tdd-z.md");
  });
});
