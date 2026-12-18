// The `rex` commands a harness pane needs: opening one, asking whether its
// program still runs, typing into it and closing it. A pane's id is kept as
// Rex gives it and never interpreted. Each operation reports what went wrong
// instead of throwing, so each caller words it its own way.
import { REX_SESSION_VARS } from "./rex-env";

export interface PaneSplit {
  side: "right" | "below";
  cwd: string;
  label: string;
  focus: boolean;
  command: string[];
}

/**
 * Runs `rex` without the caller's Rex session variables. Rex looks for a named
 * block only in the session those name, and a pane can be in another session
 * than the process asking about it.
 */
function rexCommand(args: string[], server?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !REX_SESSION_VARS.includes(name)));
  const chosen = server ?? process.env.REX_SERVER;
  if (chosen) env.REX_SERVER = chosen;
  try {
    return Bun.spawnSync(["rex", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    return { exitCode: -1, stdout: Buffer.from(""), stderr: Buffer.from(`rex could not be run: ${error}`) };
  }
}

type RexResult = ReturnType<typeof rexCommand>;

/** The last line Rex wrote on stderr, or its exit status when it wrote none. */
function rexProblem(result: RexResult): string {
  const line = result.stderr
    .toString()
    .trim()
    .split("\n")
    .at(-1)
    ?.replace(/^Error: /, "");
  return line || `exited with status ${result.exitCode}`;
}

function reply<T>(stdout: Buffer): Partial<T> | null {
  try {
    return JSON.parse(stdout.toString()) as Partial<T>;
  } catch {
    return null;
  }
}

/** Opens a pane beside `anchor` in the same tab, running `command`. */
export function openPane(
  anchor: string,
  { side, cwd, label, focus, command }: PaneSplit,
): { pane: string } | { problem: string } {
  const args = ["split", "-b", anchor, "--split", side, `--focus=${focus}`, "-c", cwd, "--label", label, "--json"];
  const result = rexCommand([...args, "--", ...command]);
  if (result.exitCode !== 0) return { problem: rexProblem(result) };
  const pane = reply<{ block_ids: string[] }>(result.stdout)?.block_ids?.[0];
  return pane ? { pane } : { problem: "the split returned no pane" };
}

/** Rex's exit status for a target it has no block, window or session for. */
const TARGET_NOT_FOUND = 3;

/**
 * Whether the pane is open with its program running. A pane Rex keeps after
 * its program exited is not. An unreachable server is no proof that the pane
 * has gone, so Rex not answering is a problem.
 */
export function paneRunning(pane: string): boolean | { problem: string } {
  const result = rexCommand(["block", "call", "-b", pane, "process"]);
  if (result.exitCode === TARGET_NOT_FOUND) return false;
  const exit = result.exitCode === 0 ? reply<{ last_exit: unknown }>(result.stdout)?.last_exit : undefined;
  if (exit === undefined) return { problem: rexProblem(result) };
  return exit === null;
}

/** Types one line into the pane's program and presses Enter, as a person at its prompt would. */
export function typeLine(pane: string, line: string): string | undefined {
  const typed = rexCommand(["send", "-b", pane, line.replace(/[\r\n]+/g, " ")]);
  if (typed.exitCode !== 0) return rexProblem(typed);
  // A program that reads fast input as a paste takes an Enter in the same burst as a newline.
  Bun.sleepSync(300);
  const entered = rexCommand(["send-key", "-b", pane, "enter"]);
  if (entered.exitCode !== 0) return rexProblem(entered);
}

/** Closes the pane, ending its program. A pane already gone counts as closed. */
export function closePane(pane: string): string | undefined {
  const result = rexCommand(["block", "close", pane]);
  if (result.exitCode !== 0 && result.exitCode !== TARGET_NOT_FOUND) return rexProblem(result);
}

/** The app each native harness reports its program status to Rex under. */
export const PROGRAM_APP = { claude: "claude-code", codex: "codex" } as const;

/** What a harness tells Rex about the pane's program: one record per app. */
export function programStatus(pane: string, app: string, server?: string) {
  const result = rexCommand(["block", "call", "-b", pane, "program_status"], server);
  if (result.exitCode !== 0) return undefined;
  const records = reply<{
    records: { id?: string; app?: string; state?: string; kind?: string; msg?: string; updated_at?: string }[];
  }>(result.stdout)?.records;
  if (!Array.isArray(records)) return undefined;
  const matches = records.filter((record) => record?.app === app && (app !== "claude-code" || !record.id));
  return matches.length === 1 ? matches[0] : undefined;
}
