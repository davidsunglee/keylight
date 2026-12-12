// The documents in a task folder: `NN-<kind>-<slug>.md`, or `<kind>.md`.
//
// Shared by the CLI and the viewer. It answers questions about file names;
// each side lists the files its own way.

export interface DocumentKind {
  kind: string;
  /** How the viewer names the kind. */
  label: string;
  /** A folder of the task folder that holds every document of the kind, for a kind that would crowd the folder. */
  folder?: { name: string; label: string };
}

/** The kinds keylight's own skills write, in workflow order. */
export const BUILT_IN_KINDS: readonly DocumentKind[] = [
  { kind: "research-questions", label: "Questions" },
  { kind: "research", label: "Research" },
  { kind: "prd", label: "PRD" },
  { kind: "tdd", label: "TDD" },
  { kind: "structure-outline", label: "Outline" },
  { kind: "decisions", label: "Decisions" },
  // The review loop keeps each review's rounds in a folder of its own beside them, named for the review.
  { kind: "review-prompt", label: "Review prompt", folder: { name: "reviews", label: "Reviews" } },
  { kind: "pr-description", label: "PR" },
];

export function builtInKind(kind: string): DocumentKind | undefined {
  return BUILT_IN_KINDS.find((known) => known.kind === kind);
}

/** The built-in kind whose documents a folder of that name holds. */
export function kindOfFolder(name: string): DocumentKind | undefined {
  return BUILT_IN_KINDS.find((known) => known.folder?.name === name);
}

export interface DocumentName {
  kind: string;
  /** Empty for a document named `<kind>.md`. */
  slug: string;
}

/** Match longer kinds first so research-questions never becomes research with a questions slug. */
export function documentParser(kinds: readonly string[]) {
  const ordered = [...kinds].sort((a, b) => b.length - a.length);
  return (name: string): DocumentName | null => {
    const stem = /^(.+)\.md$/.exec(name)?.[1];
    if (stem === undefined) return null;
    if (kinds.includes(stem)) return { kind: stem, slug: "" };
    const rest = /^\d+-(.+)$/.exec(stem)?.[1];
    if (rest === undefined) return null;
    const kind = ordered.find((known) => rest === known || rest.startsWith(`${known}-`));
    return kind === undefined ? null : { kind, slug: rest.slice(kind.length + 1) };
  };
}

/** The latest file of each kind by numeric filename order, independent of modification time. */
export function newestDocuments(names: readonly string[], parse: ReturnType<typeof documentParser>) {
  const latest = new Map<string, string>();
  for (const name of names) {
    const doc = parse(name);
    if (!doc) continue;
    const previous = latest.get(doc.kind);
    if (!previous || previous.localeCompare(name, undefined, { numeric: true }) <= 0) latest.set(doc.kind, name);
  }
  return latest;
}

/** The name for a new document among `names`: numbered one past the highest number there. */
export function nextDocumentName(names: readonly string[], kind: string, slug: string): string {
  const numbers = names.map((name) => Number(/^(\d+)-/.exec(name)?.[1] ?? 0));
  return `${String(Math.max(0, ...numbers) + 1).padStart(2, "0")}-${kind}-${slug}.md`;
}

export function phaseProgress(document: string): { total: number; done: number } {
  // A heading shown inside a code block is an example, not a phase.
  const text = document.replace(/^(`{3,}|~{3,}).*\n[\s\S]*?^\1.*$/gm, "");
  const headings = text.match(/^#{2,4}\s+(?:✅\s*)?Phase\s+\d+.*$/gm) ?? [];
  return { total: headings.length, done: headings.filter((h) => h.includes("✅")).length };
}
