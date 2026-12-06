import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { TellReceipt, TellTarget } from "../core/tells";

export const CLAUDE_TELL_MOD = join(import.meta.dir, "claude-tell-mod");

function launchDirectory(launch: string, path?: string) {
  if (path && isAbsolute(path) && /^[a-f0-9-]{36}$/.test(launch) && basename(path) === `keylight-claude-${launch}`)
    return path;
}

function outside(path: string, root: string) {
  const fromRoot = relative(root, realpathSync(path));
  return fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot);
}

export function openClaudeTellDirectory(launch: string, artifactRoot: string) {
  const parent = [tmpdir(), homedir()].find((candidate) => outside(candidate, artifactRoot));
  if (!parent) return;
  const path = join(realpathSync(parent), `keylight-claude-${launch}`);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

export function closeClaudeTellDirectory(launch: string, directory: string) {
  const path = launchDirectory(launch, directory);
  if (path) rmSync(path, { recursive: true, force: true });
}

function publish(path: string, data: object) {
  writeFileSync(`${path}.part`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${path}.part`, path);
}

export async function sampleClaude(target: TellTarget | undefined) {
  const path = target && launchDirectory(target.launch, target.directory);
  if (!path || !existsSync(path)) return "unavailable";
  const nonce = crypto.randomUUID();
  const ask = join(path, `ask-${nonce}`);
  const answer = join(path, `answer-${nonce}`);
  try {
    publish(ask, target!);
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      if (existsSync(answer)) {
        const state = readFileSync(answer, "utf8");
        if (state === "idle" || state === "working" || state === "question" || state === "permission") return state;
        if (state === "unknown") return state;
      }
      await Bun.sleep(20);
    }
  } catch {
    // The foreground process can exit during the exchange.
  } finally {
    rmSync(ask, { force: true });
    rmSync(answer, { force: true });
  }
  return "unavailable";
}

export async function offerClaude(target: TellTarget, attempt: { ref: string; message: string }): Promise<TellReceipt> {
  const path = launchDirectory(target.launch, target.directory);
  if (!path) return { receipt: "failed", problem: "the Claude tell mod has no launch directory" };
  const offer = join(path, `offer-${attempt.ref}`);
  const taken = join(path, `taken-${attempt.ref}`);
  const drop = join(path, `drop-${attempt.ref}`);
  try {
    publish(offer, { ...target, ...attempt });
  } catch (error) {
    return { receipt: "failed", problem: `could not publish the Claude tell: ${error}` };
  }
  const started = join(path, `started-${attempt.ref}`);
  let until = Date.now() + 5000;
  while (existsSync(path)) {
    if (existsSync(started)) {
      rmSync(started, { force: true });
      return { receipt: "queued" };
    }
    if (existsSync(drop)) {
      const problem = readFileSync(drop, "utf8");
      rmSync(drop, { force: true });
      rmSync(taken, { force: true });
      return { receipt: "failed", problem };
    }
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
