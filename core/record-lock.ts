import { Database } from "bun:sqlite";
import { join } from "node:path";

/** SQLite's write lock is released by the OS even when the process dies inside the action. */
export function withRecordLock<T>(folder: string, action: () => T): T {
  const lock = new Database(join(folder, ".keylight-lock.sqlite"), { create: true });
  try {
    lock.run("PRAGMA busy_timeout = 30000");
    lock.run("BEGIN IMMEDIATE");
    return action();
  } finally {
    lock.close();
  }
}
