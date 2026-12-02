// `keylight viewer`: the local viewer that serves the artifact root.

import { existsSync, mkdirSync } from "node:fs";
import type { Entity, Invocation } from "../commands";
import { type Config, localUrl } from "../config";
import { nextLine } from "../say";
import { TaskError } from "../task";

async function serve({ config }: Invocation): Promise<number> {
  const { startViewer } = await import("../../viewer/server");
  if (!existsSync(config.root)) throw new TaskError(`artifact root does not exist: ${config.root}`);
  const viewer = startViewer(config);
  console.log(`keylight viewer: ${localUrl(config)}  (root: ${config.root})`);
  if (config.publicUrl) console.log(`public links: ${config.publicUrl}`);
  process.on("SIGTERM", () => {
    void viewer.stop();
    process.exit(0);
  });
  return 0;
}

async function stop({ config }: Invocation): Promise<number> {
  const { stopViewer } = await import("../viewer-process");
  const root = await stopViewer(config);
  console.log(root ? `Stopped the viewer for ${root}.` : "No viewer is running.");
  return 0;
}

/** `open` and `url`: print the link to a path under the root, starting the viewer when none is running. */
async function showLink(invocation: Invocation, open: boolean): Promise<number> {
  const { ensureViewer, viewerLink } = await import("../viewer-process");
  const { config } = invocation;
  ensureRoot(config, invocation.value("root") !== undefined);
  const link = viewerLink(config, invocation.positionals[0]);
  const problem = await ensureViewer(config);
  if (problem && open) throw new TaskError(problem.fix ? `${problem.why}\n${nextLine(problem.fix)}` : problem.why);
  // `url` always prints the link: an agent's sandbox may block local network
  // while the viewer is running fine outside it.
  console.log(link);
  // Only a person at a terminal is told; an agent would relay the note as if it were a failure.
  if (problem && process.stderr.isTTY) {
    const rest = problem.fix
      ? nextLine(problem.fix)
      : `The link works once the viewer is running.\n${nextLine("keylight viewer open")}`;
    console.error(`keylight: ${problem.why}\n${rest}`);
  }
  if (open && !invocation.has("no-open")) {
    // Open the local address: the public one may only resolve from other devices.
    const local = link.replace(config.publicUrl ?? localUrl(config), localUrl(config));
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", local], {
      stdio: ["ignore", "ignore", "ignore"],
    });
  }
  return 0;
}

/** The default root is created on first use; one the user named must already exist. */
function ensureRoot(config: Config, namedByFlag: boolean) {
  if (existsSync(config.root)) return;
  if (namedByFlag || process.env.KEYLIGHT_ROOT) throw new TaskError(`artifact root does not exist: ${config.root}`);
  mkdirSync(config.root, { recursive: true });
}

export const viewer: Entity = {
  commands: {
    serve: { summary: "run the viewer in the foreground", run: serve },
    stop: { summary: "stop a background viewer", run: stop },
    open: {
      summary: "open an artifact (or the task index) in the viewer",
      args: "[path]",
      options: { "no-open": { about: "print the link and start the viewer without opening a browser" } },
      run: (invocation) => showLink(invocation, true),
    },
    url: {
      summary: "print the link without opening a browser",
      args: "[path]",
      run: (invocation) => showLink(invocation, false),
    },
  },
};
