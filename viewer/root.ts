// What a path below a base directory names, and what a directory lists. The
// viewer reaches a file only through here, so nothing outside the base is served.

import { readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { BUILT_IN_KINDS, type DocumentName, documentParser } from "../core/documents";

export const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);

const parseDocument = documentParser(BUILT_IN_KINDS.map(({ kind }) => kind));
export const isDocumentExtension = (ext: string) => /^\.mdx?$/i.test(ext);

export interface Entry {
  abs: string;
  /** Relative to the base it was found under. */
  rel: string;
  name: string;
  kind: "dir" | "doc" | "html" | "image" | "file";
  mtime: number;
  size: number;
  /** Classified for directory listings only. */
  document?: DocumentName;
}

// Codes for a path that names no file: missing, removed while a request was in
// flight, a symlink loop, or a name too long to exist.
const NO_SUCH_PATH = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);

export function isNoSuchPath(error: unknown): boolean {
  return NO_SUCH_PATH.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

/**
 * Where `path` is below `root` once symlinks are resolved, or null when it is outside or names no file.
 * Any other failure to resolve it, such as an unreadable directory, is thrown.
 */
export function relativeInRoot(root: string, path: string): string | null {
  let real: string;
  let realRoot: string;
  try {
    real = realpathSync(path);
    realRoot = realpathSync(root);
  } catch (error) {
    if (isNoSuchPath(error)) return null;
    throw error;
  }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
  return relative(realRoot, real);
}

function entry(base: string, abs: string, stat: Stats): Entry {
  return {
    abs,
    rel: relative(base, abs),
    name: basename(abs),
    kind: kindOf(abs, stat.isDirectory()),
    mtime: stat.mtimeMs,
    size: stat.size,
  };
}

function kindOf(name: string, isDir: boolean): Entry["kind"] {
  if (isDir) return "dir";
  const ext = extname(name).toLowerCase();
  if (isDocumentExtension(ext)) return "doc";
  if (ext === ".html" || ext === ".htm") return "html";
  if (IMAGE_EXT.has(ext)) return "image";
  return "file";
}

/**
 * The file or directory `rel` names below `base`, or null when it is outside `base` or names no file.
 * One removed while it is looked up throws an error `isNoSuchPath` recognizes.
 */
export function lookup(base: string, rel: string): Entry | null {
  if (rel.includes("\0")) return null;
  const abs = resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + sep)) return null;
  if (relativeInRoot(base, abs) === null) return null;
  return entry(base, abs, statSync(abs));
}

/** The documents, artifacts and directories in `dir`, a directory below `root`, in name order. */
export function list(root: string, dir: string): Entry[] {
  const out: Entry[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith(".") || d.name === "node_modules") continue;
    const abs = join(dir, d.name);
    let found: Entry;
    try {
      // A symlink that is broken or leaves the root is never served, so it is not listed.
      if (d.isSymbolicLink() && relativeInRoot(root, abs) === null) continue;
      found = entry(root, abs, statSync(abs));
    } catch {
      // Removed since the directory was read, or unreadable: a listing leaves out
      // what it cannot describe, where a request for it reports the failure.
      continue;
    }
    if (found.kind === "doc") found.document = parseDocument(found.name) ?? undefined;
    if (found.kind !== "file") out.push(found);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
