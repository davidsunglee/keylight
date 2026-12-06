import { Database } from "bun:sqlite";
import { lstatSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const DATABASE = ".keylight-lock.sqlite";
const TIMEOUT_MS = 30_000;
// An old writer treats a lock whose target cannot be stat'ed as freshly held.
// The database is a regular file, so this target can never resolve.
const LEGACY_MARKER = `${DATABASE}/held`;

function takeLegacyLock(path: string) {
  const deadline = performance.now() + TIMEOUT_MS;
  for (;;) {
    try {
      symlinkSync(LEGACY_MARKER, path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Holding the SQLite transaction proves the previous marker's owner is gone.
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(path) === LEGACY_MARKER) return;
    if (performance.now() >= deadline)
      throw new Error(
        `Timed out waiting for the pre-update task lock at ${path}. If it was abandoned, stop all pre-update Keylight processes for this task before removing the lock and retrying.`,
      );
    Bun.sleepSync(2);
  }
}

/** Serializes updated writers and writers still running from before an in-place update. */
export function withRecordLock<T>(folder: string, action: () => T): T {
  const lock = new Database(join(folder, DATABASE), { create: true });
  const legacy = join(folder, ".keylight.lock");
  try {
    lock.run(`PRAGMA busy_timeout = ${TIMEOUT_MS}`);
    lock.run("BEGIN IMMEDIATE");
    takeLegacyLock(legacy);
    try {
      return action();
    } finally {
      unlinkSync(legacy);
    }
  } finally {
    lock.close();
  }
}
