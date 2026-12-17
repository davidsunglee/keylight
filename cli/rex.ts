// What keylight knows about Rex: the shared harness's pane operations, worded
// as keylight's errors, and the status keylight reports for its own pane.

import {
  openPane,
  type PaneSplit,
  PROGRAM_APP,
  paneRunning,
  programStatus,
} from "../plugin/skills/review-loop/scripts/harness";
import { TaskError } from "./errors";

/** The pane this process runs in, or undefined outside Rex. */
export function currentPane(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.REX_BLOCK || undefined;
}

/** Opens a pane beside `anchor` in the same tab, running `command`, and returns the new pane's id. */
export function splitPane(anchor: string, split: PaneSplit): string {
  const opened = openPane(anchor, split);
  if ("problem" in opened) throw new TaskError(`rex: ${opened.problem}`);
  return opened.pane;
}

/**
 * Whether the pane is still open with its program running. A pane Rex keeps
 * after its program failed is not. Throws when Rex cannot say: an unreachable
 * server is no proof that the pane has gone.
 */
export function isPaneAlive(pane: string): boolean {
  const running = paneRunning(pane);
  if (typeof running === "object")
    throw new TaskError(`rex could not say whether pane ${pane} is running: ${running.problem}`);
  return running;
}

/** The program's own record, which can coexist with the runner's status in the same pane. */
export const nativeProgramStatus = programStatus;

/** What a native harness last told Rex about its program in `pane`. */
export const harnessProgramStatus = (pane: string, harness: keyof typeof PROGRAM_APP) =>
  programStatus(pane, PROGRAM_APP[harness]);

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
