import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { LiveTellTarget, TellReceipt } from "./step-progress";

export const CLAUDE_TELL_MOD = join(import.meta.dir, "claude-tell-mod");

function launchDirectory(launch: string, path?: string) {
  if (path && isAbsolute(path) && /^[a-f0-9-]{36}$/.test(launch) && basename(path) === `keylight-claude-${launch}`)
    return path;
}

function taskFolderIdentity(folder: string) {
  const { dev, ino } = statSync(folder);
  return `${dev}:${ino}`;
}

export function openClaudeTellDirectory(launch: string, artifactRoot: string, folder: string) {
  for (const candidate of [tmpdir(), homedir()]) {
    let allocated: string | undefined;
    try {
      const parent = realpathSync(candidate);
      const fromRoot = relative(artifactRoot, parent);
      if (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)) continue;
      const path = join(parent, `keylight-claude-${launch}`);
      mkdirSync(path, { mode: 0o700 });
      allocated = path;
      writeFileSync(join(path, "owner"), taskFolderIdentity(folder), { mode: 0o600 });
      return path;
    } catch {
      if (allocated) rmSync(allocated, { recursive: true, force: true });
    }
  }
}

function ownedDirectory(launch: string, directory: string, folder: string) {
  const path = launchDirectory(launch, directory);
  try {
    if (path && readFileSync(join(path, "owner"), "utf8") === taskFolderIdentity(folder)) return path;
  } catch {
    // An exited launch may already have been retired.
  }
}

export function replayClaudeReports(
  launch: string,
  directory: string,
  folder: string,
  replay: (kind: string, payload: string) => void,
) {
  const path = ownedDirectory(launch, directory, folder);
  if (path) replayDirectory(path, replay);
}

function replayDirectory(directory: string, replay: (kind: string, payload: string) => void) {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!/^report-tell-(end|drop)-/.test(name) || name.endsWith(".part")) continue;
    const file = join(directory, name);
    let report: string;
    try {
      report = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const { kind, payload } = JSON.parse(report);
    if (kind === "tell-end" || kind === "tell-drop") replay(kind, JSON.stringify(payload));
    rmSync(file, { force: true });
  }
}

export function closeClaudeTellDirectory(
  launch: string,
  directory: string,
  folder: string,
  replay?: (kind: string, payload: string) => void,
) {
  const path = ownedDirectory(launch, directory, folder);
  if (!path) return;
  if (replay) replayDirectory(path, replay);
  rmSync(path, { recursive: true, force: true });
}

function publish(path: string, data: object) {
  writeFileSync(`${path}.part`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${path}.part`, path);
}

const readinessStates = ["idle", "working", "question", "permission", "unknown"] as const;

export async function sampleClaude(
  target: Pick<LiveTellTarget, "launch" | "directory" | "occurrence" | "session" | "pane"> | undefined,
  observingTurn?: string,
) {
  const path = target && launchDirectory(target.launch, target.directory);
  if (!path || !existsSync(path)) return "unavailable";
  const nonce = crypto.randomUUID();
  const ask = join(path, `ask-${nonce}`);
  const answer = join(path, `answer-${nonce}`);
  try {
    publish(ask, { ...target, observingTurn });
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      for (const state of readinessStates) if (existsSync(`${answer}-${state}`)) return state;
      await Bun.sleep(20);
    }
  } catch {
    // The foreground process can exit during the exchange.
  } finally {
    rmSync(ask, { force: true });
    for (const state of readinessStates) rmSync(`${answer}-${state}`, { force: true });
  }
  return "unavailable";
}

export async function offerClaude(
  target: LiveTellTarget,
  attempt: { ref: string; message: string },
): Promise<TellReceipt> {
  const path = launchDirectory(target.launch, target.directory);
  if (!path) return { receipt: "failed", problem: "the Claude tell mod has no launch directory" };
  const offer = join(path, `offer-${attempt.ref}`);
  const taken = join(path, `taken-${attempt.ref}`);

  try {
    publish(offer, { ...target, ...attempt });
  } catch (error) {
    return { receipt: "failed", problem: `could not publish the Claude tell: ${error}` };
  }
  let until = Date.now() + 5000;
  while (existsSync(path)) {
    if (!existsSync(offer) && !existsSync(taken)) return { receipt: "queued" };
    if (Date.now() >= until) {
      if (!existsSync(taken) && (await sampleClaude(target)) !== "unavailable") {
        until = Date.now() + 5000;
      } else break;
    }
    await Bun.sleep(100);
  }
  try {
    rmSync(offer);
    return { receipt: "failed", problem: "the Claude tell mod stopped responding before taking the offer" };
  } catch {
    return { receipt: "uncertain", problem: "the Claude tell mod has not reported the submitted turn" };
  }
}
