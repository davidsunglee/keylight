// The background viewer: the one answering on the configured port, started
// detached when none does, so every command that prints a link can rely on it.

import { closeSync, existsSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { isViewerPing, PING_PATH, type Ping, relativeInRoot, viewPath } from "../viewer/server";
import { type Config, localUrl } from "./config";
import { TaskError } from "./errors";

export interface ViewerProblem {
  why: string;
  /** The command that clears the problem, when there is one. */
  fix?: string;
}

async function ping(config: Config): Promise<Ping | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}${PING_PATH}`, { signal: AbortSignal.timeout(500) });
    const body: unknown = await res.json();
    return isViewerPing(body) ? body : null;
  } catch {
    return null;
  }
}

const INTERRUPTS = ["SIGINT", "SIGTERM"] as const;

/** Starts the viewer for the root unless it is already running. Returns null when it is. */
export async function ensureViewer(config: Config): Promise<ViewerProblem | null> {
  const running = await ping(config);
  if (running) {
    if (running.root !== config.root) {
      return {
        why: `port ${config.port} already serves ${running.root}. Pass --port to use another port, or stop that viewer.`,
        fix: "keylight viewer stop",
      };
    }
    return null;
  }
  const log = join(tmpdir(), `keylight-viewer-${config.port}.log`);
  const args = [
    join(import.meta.dir, "keylight.ts"),
    "viewer",
    "serve",
    "--root",
    config.root,
    "--port",
    String(config.port),
    "--config",
    config.configDir,
    // Passed even when empty, so the viewer cannot fall back to a KEYLIGHT_PUBLIC_URL this invocation overrode.
    "--public-url",
    config.publicUrl ?? "",
  ];
  const out = openSync(log, "a");
  let child: Subprocess;
  try {
    child = Bun.spawn([process.execPath, ...args], { stdio: ["ignore", out, out], detached: true });
    child.unref();
  } finally {
    closeSync(out);
  }
  // Until the viewer answers, no `keylight viewer stop` can find it, so an interrupt
  // ends it here before this process dies by the same signal.
  const interrupted = (signal: NodeJS.Signals) => {
    child.kill();
    release();
    process.kill(process.pid, signal);
  };
  const release = () => {
    for (const signal of INTERRUPTS) process.off(signal, interrupted);
  };
  for (const signal of INTERRUPTS) process.on(signal, interrupted);
  try {
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(100);
      if (await ping(config)) return null;
    }
  } finally {
    release();
  }
  // Left running: an agent's sandbox can block the ping while the viewer serves.
  return { why: `the viewer could not be reached or started from here. Its log is ${log}.` };
}

/** Stops the viewer on the port. Returns the root it served, or null when none was running. */
export async function stopViewer(config: Config): Promise<string | null> {
  const running = await ping(config);
  if (!running) return null;
  process.kill(running.pid, "SIGTERM");
  return running.root;
}

/** The viewer's link to `target`, a path under the root; a path through a worktree's task link gives the same link. */
export function viewerLink(config: Config, target: string | undefined): string {
  const base = config.publicUrl ?? localUrl(config);
  if (!target) return `${base}/`;
  const abs = resolve(target);
  if (!existsSync(abs)) throw new TaskError(`no such file: ${target}`);
  const rel = relativeInRoot(config.root, abs);
  if (rel === null) {
    throw new TaskError(
      `${target} is not under the artifact root ${config.root}. Pass --root to view another directory.`,
    );
  }
  return rel ? `${base}${viewPath(rel)}` : `${base}/`;
}
