// Keeps the reviews of a review folder used outside a Keylight task. One lock
// over the folder serializes every decision, and progress is replaced whole,
// so a reader sees one decision's result or the one before it.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewStore, ReviewsByBoundary } from "./contracts";

const WAIT_MS = 30_000;

/** Runs `action` holding the folder's lock. SQLite releases it when its holder exits, even by a crash. */
function locked<T>(root: string, action: () => T): T {
  const database = new Database(join(root, ".review-lock.sqlite"), { create: true });
  try {
    database.run(`PRAGMA busy_timeout = ${WAIT_MS}`);
    database.run("BEGIN IMMEDIATE");
    return action();
  } finally {
    database.close();
  }
}

export function standaloneStore(root: string): ReviewStore & { read(): ReviewsByBoundary } {
  const progress = join(root, ".review-progress.json");
  const read = (): ReviewsByBoundary => (existsSync(progress) ? JSON.parse(readFileSync(progress, "utf8")) : {});
  return {
    read,
    change(apply) {
      mkdirSync(root, { recursive: true });
      return locked(root, () => {
        const reviews = read();
        const before = JSON.stringify(reviews);
        const result = apply(reviews);
        if (JSON.stringify(reviews) !== before) {
          writeFileSync(`${progress}.part`, `${JSON.stringify(reviews, null, 2)}\n`);
          renameSync(`${progress}.part`, progress);
        }
        return result;
      });
    },
  };
}
