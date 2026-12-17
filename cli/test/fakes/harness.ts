// Stands in for `claude` and `codex` when the tests put cli/test/fakes first
// on PATH. Each launch is recorded, then acts as the test's plan says for the
// step it was launched for (KEYLIGHT_STEP), for "queue" when it is `codex queue`,
// or for "naming" when no step is set. A headless reviewer, launched for a
// review the step's session asked for, answers instead as fakes/reviewer.ts
// does, from $FAKE_HARNESS_DIR/reviewer unless FAKE_REVIEWER_DIR names another.
//
//   $FAKE_HARNESS_DIR/launches.jsonl         one Launch per line, appended
//   $FAKE_HARNESS_DIR/plan.json              { [step]: Act[] }, one Act taken per launch
//   $FAKE_HARNESS_DIR/help/<command>.txt     what `<command> --help` prints, e.g. "codex exec"
//   $FAKE_HARNESS_DIR/runs.jsonl             one Run per command a session ran, appended
//   $FAKE_HARNESS_DIR/cues/<name>            written by the test to let a waiting session go on
//
// An Act with a session stays open, as an ordinary session does, and makes its
// moves in order. It runs the hook commands it was handed in its own argv, in
// each harness's form, with the session's id in the payload: a payload
// recorded from a live session (fixtures/hooks/<program>/<name>.json), or
// one that names only the session and the event.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface Act {
  stdout?: string;
  /** A file whose contents are printed to standard output, such as a recorded transcript. */
  replay?: string;
  /** Files to write, relative to the task folder, or absolute. */
  write?: Record<string, string>;
  /** Interactive Codex sessions to file under CODEX_HOME, each started after the last, with a helper thread before them. */
  codexSessions?: string[];
  exit?: number;
  /** A session that stays open, and what happens in it, in order. It stays until ended unless it exits. */
  session?: Move[];
  /** The thread id a new Codex session reports. */
  thread?: string;
}

export type Move =
  /**
   * Runs the hook for the event with the recorded payload `payload`, reporting
   * `session` instead of the session's own id when given.
   */
  | {
      hook: "prompt" | "turn-end" | "permission" | "permission-prompt" | "tool-end";
      payload?: string;
      session?: string;
    }
  | { write: Record<string, string> }
  /** A command run as the session's tool call, such as "keylight step deliver". */
  | { run: string }
  | { awaitCue: string }
  /** The person quits the session. */
  | { exit: number };

export interface Run {
  command: string;
  code: number;
  stdout: string;
  stderr: string;
}

export interface Launch {
  program: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

const [program = "", ...argv] = process.argv.slice(2);
const dir = process.env.FAKE_HARNESS_DIR;
if (!dir) throw new Error(`fake ${program}: FAKE_HARNESS_DIR is not set`);

function printHelp(): never {
  const command = [program, ...argv.slice(0, argv.indexOf("--help"))].join(" ");
  const file = join(dir as string, "help", `${command}.txt`);
  if (!existsSync(file)) {
    if (program === "codex" && process.env.KEYLIGHT_STEP) {
      process.stdout.write("      --approve-for-me\n");
      process.exit(0);
    }
    process.stderr.write(`error: unrecognized subcommand in "${command}"\n`);
    process.exit(2);
  }
  process.stdout.write(readFileSync(file, "utf8"));
  process.exit(0);
}

function fileCodexSessions(ids: string[]) {
  const now = new Date();
  const day = [
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ];
  const sessions = join(process.env.CODEX_HOME as string, "sessions", ...day);
  mkdirSync(sessions, { recursive: true });
  const meta = (threadId: string, source: string, at: number) =>
    `${JSON.stringify({ type: "session_meta", payload: { id: threadId, timestamp: new Date(at).toISOString(), cwd: process.cwd(), thread_source: source } })}\n`;
  writeFileSync(join(sessions, "rollout-helper.jsonl"), meta("helper", "subagent", now.getTime()));
  // Written newest first, so the order files are listed in says nothing about which started first.
  for (const [i, id] of [...ids.entries()].reverse()) {
    writeFileSync(join(sessions, `rollout-${id}.jsonl`), meta(id, "user", now.getTime() + 1 + i));
  }
}

if (argv.includes("--help")) printHelp();

/**
 * A launch of the review-loop runtime's reviewer: its Codex policy checks, a
 * turn held to the findings schema, a native reviewer given a hook target, or
 * a message queued to a native Codex reviewer in its own home.
 */
const reviewer =
  process.env.KEYLIGHT_REVIEWER_HOOK !== undefined ||
  (program === "codex"
    ? argv[0] === "app-server" ||
      argv.includes("--output-schema") ||
      (argv[0] === "queue" && /\/keylight-review\/codex-homes\//.test(process.env.CODEX_HOME ?? ""))
    : program === "claude" && argv.includes("--json-schema"));
if (reviewer) {
  process.env.FAKE_REVIEWER_DIR ??= join(dir, "reviewer");
  await import("./reviewer");
}

// `codex queue` acts as the plan says for "queue".
const step = program === "codex" && argv[0] === "queue" ? "queue" : (process.env.KEYLIGHT_STEP ?? "naming");
// Only what keylight sets or must withhold is kept: the inherited rest can hold credentials, and a failed assertion prints it.
const kept = ["KEYLIGHT_", "CLAUDE_CODE_SUBAGENT_", "REX_"];
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => kept.some((prefix) => key.startsWith(prefix))),
) as Record<string, string>;
const launch: Launch = { program, argv, cwd: process.cwd(), env };
appendFileSync(join(dir, "launches.jsonl"), `${JSON.stringify(launch)}\n`);

const planFile = join(dir, "plan.json");
const plan = existsSync(planFile) ? (JSON.parse(readFileSync(planFile, "utf8")) as Record<string, Act[]>) : {};
const act = plan[step]?.shift() ?? {};
writeFileSync(planFile, JSON.stringify(plan));

function writeFiles(files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(process.env.KEYLIGHT_TASK_FOLDER ?? process.cwd(), path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

const HOOK_EVENTS = {
  prompt: "UserPromptSubmit",
  "turn-end": "Stop",
  permission: "PermissionRequest",
  "permission-prompt": "Notification",
  "tool-end": "PostToolUse",
};
const RECORDED = join(import.meta.dir, "..", "fixtures", "hooks");
const CODEX_VALUE_FLAGS = new Set(["-m", "-c", "-s", "-a", "--add-dir"]);

/** The command a hook runs for the event, read from the argv as each harness takes its hooks. */
function hookCommand(event: string): string | undefined {
  if (program === "claude") {
    const settings = argv[argv.indexOf("--settings") + 1];
    if (!argv.includes("--settings") || !settings) return undefined;
    return JSON.parse(settings).hooks?.[event]?.[0]?.hooks?.[0]?.command;
  }
  const override = argv.find((arg) => arg.startsWith(`hooks.${event}=`));
  return override && /command="([^"]*)"/.exec(override)?.[1];
}

/** The session's id as the harness would know it: given on the command line, or for a new Codex thread, its own. */
function sessionId(): string {
  if (program === "claude") return argv[argv.indexOf(argv.includes("--resume") ? "--resume" : "--session-id") + 1]!;
  if (argv[0] !== "resume") return act.thread ?? "codex-thread";
  const positionals = argv
    .slice(1)
    .filter((arg, i, rest) => !arg.startsWith("-") && !CODEX_VALUE_FLAGS.has(rest[i - 1]!));
  return positionals[0]!;
}

async function play(moves: Move[]) {
  const id = sessionId();
  const toolEnv = { ...process.env, [program === "claude" ? "CLAUDE_CODE_SESSION_ID" : "CODEX_THREAD_ID"]: id };
  for (const move of moves) {
    if ("hook" in move) {
      const command = hookCommand(HOOK_EVENTS[move.hook]);
      if (!command) continue;
      const recorded = move.payload
        ? JSON.parse(readFileSync(join(RECORDED, program, `${move.payload}.json`), "utf8"))
        : {};
      const payload = JSON.stringify({
        ...recorded,
        session_id: move.session ?? id,
        hook_event_name: HOOK_EVENTS[move.hook],
      });
      Bun.spawnSync(["sh", "-c", command], { stdin: new Blob([payload]), env: process.env, stdout: "ignore" });
    } else if ("write" in move) writeFiles(move.write);
    else if ("run" in move) {
      const ran = Bun.spawnSync(["sh", "-c", move.run], { env: toolEnv, stdout: "pipe", stderr: "pipe" });
      const run: Run = {
        command: move.run,
        code: ran.exitCode,
        stdout: ran.stdout.toString(),
        stderr: ran.stderr.toString(),
      };
      appendFileSync(join(dir as string, "runs.jsonl"), `${JSON.stringify(run)}\n`);
    } else if ("awaitCue" in move) {
      while (!existsSync(join(dir as string, "cues", move.awaitCue))) await Bun.sleep(20);
    } else process.exit(move.exit);
  }
  // Open until the runner ends it, as a session waiting at its prompt is.
  setInterval(() => {}, 1 << 30);
}

writeFiles(act.write ?? {});
if (act.codexSessions) fileCodexSessions(act.codexSessions);
if (act.replay) process.stdout.write(readFileSync(act.replay));
if (act.stdout) process.stdout.write(act.stdout);
if (act.session) await play(act.session);
else process.exit(act.exit ?? 0);
