import { closeSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const LOCK_FILE = ".keylight.lock";
/**
 * A lock is held for one read and write, with at most one step's event log read
 * between them. One this old belongs to a process that died holding it.
 */
const LOCK_ABANDONED_MS = 1000;

/** Runs `action` holding the folder's lock, which every change to the record takes for its read and write. */
export function withRecordLock<T>(folder: string, action: () => T): T {
  const lock = join(folder, LOCK_FILE);
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (lockAge(lock) > LOCK_ABANDONED_MS) rmSync(lock, { force: true });
      else Bun.sleepSync(2);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** How long ago the lock was taken; 0 when it has just been released. */
function lockAge(lock: string): number {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch {
    return 0;
  }
}
