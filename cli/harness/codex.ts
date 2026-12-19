import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CODEX_QUESTION_TOOL_KEY,
  CODEX_QUESTION_TOOL_OFF,
  codexHookArgs,
  codexModelArgs,
  tellCarrier,
  tellContextOutput,
} from "../../plugin/skills/review-loop/scripts/harness";
import { nativeProgramStatus } from "../rex";
import type { TellReceipt } from "../step-progress";
import { HOOK_EVENTS, HOOK_KINDS, type HookPayload, hookCommand, hookReader, text } from "./hooks";
import {
  type Harness,
  harnessEnv,
  isOneShot,
  openingMessage,
  type PreparedSession,
  type SessionRequest,
  sessionLabel,
  startSession,
} from "./session";

const HOOK_TIMEOUT_S = 30;
// Codex fires no prompt hook for a subagent's return, and lists no background work at a turn end.
const readCodexHook = hookReader(
  () => "person",
  () => ({ background: 0 }),
);

const codexHooks = () =>
  codexHookArgs(
    HOOK_KINDS.map((kind) => [HOOK_EVENTS[kind], hookCommand(kind)]),
    HOOK_TIMEOUT_S,
  );

const APPROVE_FOR_ME = "--approve-for-me";

const CODEX_PERMISSION_OPTIONS = new Set([
  "--sandbox",
  "--ask-for-approval",
  APPROVE_FOR_ME,
  "--not-so-yolo",
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
]);
const CODEX_PERMISSION_KEYS = new Set([
  "sandbox_mode",
  "sandbox_workspace_write",
  "sandbox_permissions",
  "default_permissions",
  "permissions",
  "approval_policy",
  "approvals_reviewer",
]);

type CodexConflict = { arg: string; conflictsWith: "permissions" | "question tool" };

const QUESTION_TOOL_PATH = CODEX_QUESTION_TOOL_KEY.split(".");

/** The dotted path a `-c` override sets, each segment unquoted. */
function configPath(config: string): string[] {
  const [key = ""] = config.split("=", 1);
  return key.split(".").map((segment) => segment.trim().replace(/^["']|["']$/g, ""));
}

/** What a `-c` override's path would change of keylight's own settings, if anything. */
function configConflict(path: string[]): CodexConflict["conflictsWith"] | undefined {
  if (CODEX_PERMISSION_KEYS.has(path[0]!)) return "permissions";
  // A whole `tools` table replaces the question tool's setting along with the rest.
  const setsQuestionTool = path.join(".") === "tools" || QUESTION_TOOL_PATH.every((segment, i) => path[i] === segment);
  if (setsQuestionTool) return "question tool";
}

/** The `-c` override at `args[i]`, split or attached, with the words that give it. */
function configOverride(args: string[], i: number): { config: string; given: string } | undefined {
  const arg = args[i]!;
  if (arg === "-c" || arg === "--config") {
    const config = args[i + 1];
    return config === undefined ? undefined : { config, given: `${arg} ${config}` };
  }
  const config = /^(?:-c=?|--config=)(.*)$/.exec(arg)?.[1];
  return config === undefined ? undefined : { config, given: arg };
}

function conflictingCodexArg(args: string[]): CodexConflict | undefined {
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    const [option] = arg.split("=", 1);
    if (CODEX_PERMISSION_OPTIONS.has(option!) || /^-[as]/.test(arg)) return { arg, conflictsWith: "permissions" };
    const override = configOverride(args, i);
    const conflictsWith = override && configConflict(configPath(override.config));
    if (override && conflictsWith) return { arg: override.given, conflictsWith };
  }
}

function codexLaunchProblem({ launch, step }: SessionRequest): string | undefined {
  const conflict = conflictingCodexArg(launch.args ?? []);
  if (!conflict) return;
  const arg = JSON.stringify(conflict.arg);
  if (conflict.conflictsWith === "question tool")
    return `Codex argument ${arg} sets the question tool, which keylight turns off for every session. In the Keylight profile, remove it from args.`;
  return `Codex argument ${arg} conflicts with keylight's permission settings for "${step}". In the Keylight profile, remove it from args and use permissions to select an explicit sandbox.`;
}

function codexPermissionFlags({ launch, mode, supervised }: SessionRequest): string[] {
  if (launch.permissions == null) return [APPROVE_FOR_ME];
  return ["-s", launch.permissions, ...(supervised && mode === "headless" ? ["-a", "never"] : [])];
}

const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");

/** The profile a launch's args name, which Codex layers over the base config. */
function codexProfile(args: string[]): string | undefined {
  let profile: string | undefined;
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    if (arg === "-p" || arg === "--profile") profile = args[i + 1];
    else profile = /^(?:-p=?|--profile=)(.+)$/.exec(arg)?.[1] ?? profile;
  }
  return profile;
}

/**
 * The writable roots a Codex config file sets, or undefined when it sets none or cannot be read.
 * Codex resolves a relative root in a file against the file's folder but one in a `-c` override
 * against the checkout, so relative roots are resolved here; both expand `~` alike.
 */
function writableRootsIn(file: string): string[] | undefined {
  try {
    const config = Bun.TOML.parse(readFileSync(file, "utf8")) as {
      sandbox_workspace_write?: { writable_roots?: unknown };
    };
    const roots = config.sandbox_workspace_write?.writable_roots;
    if (!Array.isArray(roots)) return undefined;
    return roots
      .filter((root): root is string => typeof root === "string")
      .map((root) => (/^~(?:\/|$)/.test(root) ? root : resolve(dirname(file), root)));
  } catch {
    return undefined;
  }
}

/** The writable roots the person configured: a profile's array replaces the base config's. */
function configuredWritableRoots(args: string[]): string[] {
  const profile = codexProfile(args);
  const fromProfile = profile ? writableRootsIn(join(codexHome(), `${profile}.config.toml`)) : undefined;
  return fromProfile ?? writableRootsIn(join(codexHome(), "config.toml")) ?? [];
}

/**
 * Makes the task folder writable. `codex resume` refuses `--add-dir`, and a
 * resumed session keeps no directory added at launch, so a resume adds the
 * folder to the configured writable roots, which a `-c` override replaces
 * whole.
 */
function taskFolderArgs(folder: string, resumed: boolean, args: string[]): string[] {
  if (!resumed) return ["--add-dir", folder];
  const roots = [...new Set([...configuredWritableRoots(args), folder])];
  return ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`];
}

function prepareCodex(request: SessionRequest): PreparedSession {
  const { folder, launch, start, resume } = request;
  const oneShot = isOneShot(request);
  const resumed = !oneShot && resume !== undefined;
  const argv = oneShot ? ["codex", "exec"] : resumed ? ["codex", "resume"] : ["codex"];
  argv.push(
    ...codexModelArgs(launch),
    ...codexPermissionFlags(request),
    ...CODEX_QUESTION_TOOL_OFF,
    ...(request.supervised ? codexHooks() : []),
  );
  const launchProblem = codexLaunchProblem(request);
  argv.push(...taskFolderArgs(folder, resumed, launch.args ?? []), ...(launchProblem ? [] : (launch.args ?? [])));
  if (start) argv.push(openingMessage(`Run the \`${start.skill}\` skill.`, start));
  else argv.push(resume.id, ...(resume.message ? [resume.message] : []));
  // Codex takes no subagent settings.
  return {
    argv,
    env: harnessEnv(request),
    id: resume?.id,
    label: sessionLabel(request),
    oneShot,
    ...(launchProblem && { launchProblem }),
  };
}

export function codexStartupProblem(
  binary: string,
  session: PreparedSession,
  io: { cwd: string; env: NodeJS.ProcessEnv },
) {
  const subcommand = session.argv[1];
  if (!session.argv.includes(APPROVE_FOR_ME)) return;
  const command = ["codex", ...(subcommand === "exec" || subcommand === "resume" ? [subcommand] : [])];
  const help = Bun.spawnSync([binary, ...command.slice(1), "--help"], {
    ...io,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (help.exitCode !== 0 || !/^\s+--approve-for-me(?:\s|$)/m.test(help.stdout.toString()))
    return `\`${command.join(" ")}\` must support ${APPROVE_FOR_ME}. Update Codex (verified with 0.174.0), or set explicit permissions in the Keylight profile.`;
}

interface CodexThread {
  id: string;
  timestamp: string;
  cwd: string;
  thread_source: string;
}

/** The thread a Codex session file describes in its first line, or null for a file this code cannot read. */
function readThread(file: string, since: Date): CodexThread | null {
  try {
    if (!file.endsWith(".jsonl") || statSync(file).mtime < since) return null;
    return JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]!).payload as CodexThread;
  } catch {
    return null;
  }
}

/**
 * The id of the interactive Codex session started in `cwd` since `launched`,
 * read from the session files Codex keeps (one folder per local day, the
 * first line of each file describing the session). Undefined when none is
 * found, which leaves the step without a session to resume.
 */
function codexSessionSince(cwd: string, launched: Date): string | undefined {
  const dayDir = (day: Date) =>
    join(
      codexHome(),
      "sessions",
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"),
      String(day.getDate()).padStart(2, "0"),
    );
  // A checkout moved or removed while the session ran leaves nothing to resume.
  if (!existsSync(cwd)) return undefined;
  const places = [cwd, realpathSync(cwd)];
  const started: CodexThread[] = [];
  for (const dir of new Set([dayDir(launched), dayDir(new Date())])) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const thread = readThread(join(dir, name), launched);
      // Codex also files its own helper threads here; only the one the user talks to can be resumed.
      const ours =
        thread?.thread_source === "user" && places.includes(thread.cwd) && new Date(thread.timestamp) >= launched;
      if (ours) started.push(thread);
    }
  }
  return started.sort((a, b) => a.timestamp.localeCompare(b.timestamp))[0]?.id;
}

/**
 * Codex's command that gives an open session a message, which starts a turn
 * once the session is idle. Exported for `bun run check:harness`.
 * @public
 */
export function queueCommand(thread: string, message: string): string[] {
  return ["codex", "queue", "--thread", thread, "--message", message];
}

/** Codex starts no turn when a background command exits, so the message is queued to the session itself. */
function queueCodex(thread: string, message: string): TellReceipt {
  try {
    const result = Bun.spawnSync(queueCommand(thread, message), {
      env: process.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    if (result.exitCode === 0) return { receipt: "queued" };
    const why = result.stderr
      .toString()
      .trim()
      .split("\n")
      .at(-1)
      ?.replace(/^Error: /, "")
      .replace(/\.$/, "");
    const failed = result.exitCode === 2 || /(?:unknown|not found|no such) thread|thread .*not found/i.test(why ?? "");
    return {
      receipt: failed ? "failed" : "uncertain",
      problem: why || `codex queue exited with status ${result.exitCode}`,
    };
  } catch (err) {
    return { receipt: "failed", problem: `codex could not be run: ${(err as Error).message}` };
  }
}

/** Escape can interrupt a Codex turn without a Stop hook. Its native idle update follows that turn's activity. */
function idleAfter(status: ReturnType<typeof nativeProgramStatus>, activityAt: string) {
  return status?.state === "idle" && Date.parse(status.updated_at ?? "") > Date.parse(activityAt);
}

export const codex: Harness = {
  prepare: prepareCodex,
  readHook(kind, raw, matchTell) {
    const observed = readCodexHook(kind, raw);
    const payload = (raw ?? {}) as HookPayload;
    const turn = text(payload.turn_id);
    if (turn && (observed?.event === "turn-end" || observed?.event === "tool-end")) return { ...observed, turn };
    if (turn && observed?.event === "prompt") {
      const ref = observed.session && matchTell?.(observed.session, text(payload.prompt) ?? "");
      return { ...observed, turn, ...(ref && { ref, by: "harness" }) };
    }
    return observed;
  },
  readTellReadiness(pane, foregroundActivityAt) {
    const status = nativeProgramStatus(pane, "codex");
    if (status?.state === "blocked" && (status.kind === "question" || status.kind === "permission")) return status.kind;
    if (status?.state === "working") return "working";
    if (status?.state !== "done" && status?.state !== "idle") return "unknown";
    if (!foregroundActivityAt) return "idle";
    return idleAfter(status, foregroundActivityAt) ? "idle" : "working";
  },
  turnInterrupted: (pane, activityAt) => idleAfter(nativeProgramStatus(pane, "codex"), activityAt),
  submitTell: (target, attempt) => queueCodex(target.session, attempt.message),
  turnHook: (kind, raw) => tellCarrier("codex", kind, raw),
  contextOutput: (hook, message) => tellContextOutput("codex", hook, message),
  sessionId: (env) => env.CODEX_THREAD_ID || undefined,
  wake: (thread, message) => queueCodex(thread, message).problem ?? null,
  async run(session, io) {
    const launched = new Date();
    const code = await startSession(session, io).exited;
    if (session.oneShot) return code === 0 ? {} : { problem: { problem: `the session exited with status ${code}` } };
    return session.id ? {} : { id: codexSessionSince(io.cwd, launched) };
  },
};
