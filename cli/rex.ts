// What keylight knows about Rex, and the only place a `rex` command is
// spelled. The task record keeps a pane's id as Rex gives it and never
// interprets it.

import { TaskError } from "./errors";

/** What would point a step's session at the pane its runner runs in, where it could act on that pane. */
export const REX_SESSION_VARS = ["REX_SERVER", "REX_BLOCK", "REX_SESSION"];

/** The pane this process runs in, or undefined outside Rex. */
export function currentPane(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.REX_BLOCK || undefined;
}

export interface Split {
  side: "right" | "below";
  cwd: string;
  label: string;
  focus: boolean;
  command: string[];
}

/**
 * Runs `rex` without the caller's REX_BLOCK and REX_SESSION. Rex looks for a
 * named block only in the session those name, and a task's panes can be in
 * another session than the pane keylight runs in.
 */
function rex(args: string[], server?: string) {
  const { REX_BLOCK: _block, REX_SESSION: _session, ...env } = process.env;
  if (server) env.REX_SERVER = server;
  try {
    return Bun.spawnSync(["rex", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    throw new TaskError(`rex could not be run: ${(err as Error).message}`);
  }
}

/** The last line Rex wrote on stderr, or its exit status when it wrote none. */
function lastLine(result: ReturnType<typeof rex>): string {
  const line = result.stderr
    .toString()
    .trim()
    .split("\n")
    .at(-1)
    ?.replace(/^Error: /, "");
  return line || `exited with status ${result.exitCode}`;
}

/** Rex's JSON reply, or null when it is not JSON. */
function reply<T>(stdout: Buffer): Partial<T> | null {
  try {
    return JSON.parse(stdout.toString()) as Partial<T>;
  } catch {
    return null;
  }
}

/** Opens a pane beside `anchor` in the same tab, running `command`, and returns the new pane's id. */
export function splitPane(anchor: string, { side, cwd, label, focus, command }: Split): string {
  const args = ["split", "-b", anchor, "--split", side, `--focus=${focus}`, "-c", cwd, "--label", label, "--json"];
  const result = rex([...args, "--", ...command]);
  if (result.exitCode !== 0) throw new TaskError(`rex: ${lastLine(result)}`);
  const pane = reply<{ block_ids: string[] }>(result.stdout)?.block_ids?.[0];
  if (!pane) throw new TaskError("rex: the split returned no pane");
  return pane;
}

/** Rex's exit status for a target it has no block, window or session for. */
const TARGET_NOT_FOUND = 3;

/**
 * Whether the pane is still open with its program running. A pane Rex keeps
 * after its program failed is not. Throws when Rex cannot say: an unreachable
 * server is no proof that the pane has gone.
 */
export function isPaneAlive(pane: string): boolean {
  const result = rex(["block", "call", "-b", pane, "process"]);
  if (result.exitCode === TARGET_NOT_FOUND) return false;
  const exit = result.exitCode === 0 ? reply<{ last_exit: unknown }>(result.stdout)?.last_exit : undefined;
  if (exit === undefined) throw new TaskError(`rex could not say whether pane ${pane} is running: ${lastLine(result)}`);
  return exit === null;
}

/** The program's own record, which can coexist with the runner's status in the same pane. */
export function nativeProgramStatus(pane: string, app: string, server?: string) {
  const result = rex(["block", "call", "-b", pane, "program_status"], server);
  if (result.exitCode !== 0) return undefined;
  const records = reply<{
    records: { id?: string; app?: string; state?: string; kind?: string; updated_at?: string }[];
  }>(result.stdout)?.records;
  if (!Array.isArray(records)) return undefined;
  const matches = records.filter((record) => record?.app === app && (app !== "claude-code" || !record.id));
  return matches.length === 1 ? matches[0] : undefined;
}

/** `isPaneAlive`, asking Rex once per pane: for reading a task's facts at one moment. */
export function paneLivenessOnce(): (pane: string) => boolean {
  const seen = new Map<string, boolean>();
  return (pane) => {
    const known = seen.get(pane);
    if (known !== undefined) return known;
    const alive = isPaneAlive(pane);
    seen.set(pane, alive);
    return alive;
  };
}

/** What a program tells Rex it is doing: Rex marks the pane's tab and session from it. */
export interface ProgramStatus {
  state: "working" | "blocked" | "done" | "error";
  /** What a blocked program waits for. */
  kind?: "question" | "permission";
  /** One line naming what it does or waits for. */
  message: string;
}

/** The status record keylight reports under, apart from the one the harness in the same pane may report itself. */
const STATUS_ID = "keylight";

/** Rex's free-text values are base64 of one line with no control characters. */
const encoded = (text: string, limit: number) =>
  Buffer.from(text.replace(/\p{Cc}/gu, " ").slice(0, limit)).toString("base64");

/**
 * Reports the program status of the pane this process runs in, as Rex's
 * program status escape sequence (OSC 7501) written to its terminal. Each
 * report replaces the last.
 */
export function reportStatus({ state, kind, message }: ProgramStatus, title: string) {
  if (!process.stdout.isTTY) return;
  const pairs = [
    `state=${state}`,
    `id=${STATUS_ID}`,
    `app=${STATUS_ID}`,
    ...(kind ? [`kind=${kind}`] : []),
    `title=${encoded(title, 48)}`,
    `msg=${encoded(message, 400)}`,
  ];
  process.stdout.write(`\x1b]7501;${pairs.join(":")}\x1b\\`);
}
