import { describe, expect, test } from "bun:test";
import { BUILT_IN_KINDS, documentParser, newestDocuments, nextDocumentName, phaseProgress } from "../documents";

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

describe("phaseProgress", () => {
  const outline = [
    "# Outline",
    "",
    "## Implementation Overview",
    "",
    "#### Review",
    "",
    "No. The overview is not a phase.",
    "",
    "## ✅ Phase 1: First",
    "",
    "### Validation",
    "",
    "#### Review",
    "",
    "Yes. It changes behavior.",
    "",
    "## Phase 2: Second ✅",
    "",
    "#### Review",
    "",
    "**No.** It only renames.",
    "",
    "```markdown",
    "## Phase 9: An example",
    "#### Review",
    "Yes.",
    "```",
    "",
    "## Phase 3: Third",
    "",
    "#### Review",
    "",
    "[Yes or no, and why in a few words]",
    "",
    "## Phase 4: Fourth",
    "",
    "### Validation",
    "",
    "## Phase 5: Fifth",
    "",
    "#### Review",
    "",
    "Yes.",
    "",
    "#### Review",
    "",
    "No.",
    "",
    "## Open Questions",
    "",
    "#### Review",
    "",
    "Yes. After the last phase, so no phase's.",
    "",
  ].join("\n");

  test("each phase's number, mark and the leading Yes or No of its Review, in the same count", () => {
    const { total, done, phases } = phaseProgress(outline);
    expect({ total, done }).toEqual({ total: 5, done: 2 });
    expect(phases).toEqual([
      { number: 1, done: true, review: "yes" },
      { number: 2, done: true, review: "no" },
      { number: 3, done: false, review: "ambiguous" },
      { number: 4, done: false, review: "missing" },
      { number: 5, done: false, review: "ambiguous" },
    ]);
  });

  test("a decisions document's deeper phases end at the next heading of their level", () => {
    const decisions = "## Phases\n\n### ✅ Phase 1: a\n\n### Phase 2: b\n\n## Notes\n\n#### Review\n\nYes.\n";
    expect(phaseProgress(decisions).phases).toEqual([
      { number: 1, done: true, review: "missing" },
      { number: 2, done: false, review: "missing" },
    ]);
  });
});
