// What keylight knows about Claude Code and Codex, and the only place a flag of
// either is spelled. Each harness prepares the command that starts or resumes a
// step's session, with the environment it reads, runs a manual run's session to
// its end, reads the hooks a supervised session reports through, and wakes a
// supervisor's session. The runner asks the step's harness and never names one.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FileSink } from "bun";
import type { TellReceipt, TellTarget } from "../core/tells";
import {
  CLAUDE_TELL_MOD,
  closeClaudeTellDirectory,
  offerClaude,
  openClaudeTellDirectory,
  replayClaudeReports,
  sampleClaude,
} from "./claude-tell";
import { nativeProgramStatus } from "./rex";
import type { Launch, Step } from "./settings";

/** A new session's opening message: the skill to run, then the rest of the message in parts. */
export interface Opening {
  skill: string;
  parts: string[];
}

/** A session to resume, and a message to give it first, if any. */
export interface Resumption {
  id: string;
  message?: string;
}

export type SessionRequest = {
  step: string;
  task: string;
  folder: string;
  /** The step's own: "headless" means nobody answers its prompts. */
  mode: Step["mode"];
  launch: Launch;
  /** An ordinary session that reports through keylight's hooks, whatever the mode. */
  supervised?: boolean;
} & ({ start: Opening; resume?: never } | { resume: Resumption; start?: never });

export interface PreparedSession {
  argv: string[];
  /** Why these launch settings cannot be used. */
  launchProblem?: string;
  /** What the harness itself reads from the environment, on top of the step's own. */
  env: Record<string, string>;
  /** Known before launch only when Claude Code is given one or a session is resumed. Codex names its own. */
  id?: string;
  /** How the session is launched, e.g. `claude · opus · headless · sub-agents haiku`. */
  label: string;
  /** Takes no input and exits at the end of its turn (`claude -p`, `codex exec`). */
  oneShot: boolean;
}

export interface Problem {
  problem: string;
  /** Where to look, such as the session's log. */
  details?: string[];
  /** The command that clears the problem, when running the workflow again would only meet it again. */
  next?: string;
}

export interface SessionIo {
  cwd: string;
  env: Record<string, string>;
  /** A new file to keep the session's raw output in. */
  log(): string;
}

export interface SessionResult {
  problem?: Problem;
  /** The id of a session the harness could only find once it ended. */
  id?: string;
}

/** What a supervised session's hook reports, named the same in both harnesses. */
export type HookKind =
  | "prompt"
  | "turn-end"
  | "permission"
  | "permission-prompt"
  | "tool-end"
  | "tell-prompt"
  | "tell-gap"
  | "tell-drop"
  | "tell-readiness"
  | "tell-start"
  | "tell-end";

/** The background work a turn end lists: how much, and the sub-agents among it by id. */
interface StillRunning {
  background: number;
  agents?: string[];
}

/** What a hook reports, in keylight's terms: the harness's payload read once, where it arrives. */
export type HookObservation =
  | { event: "tell-prompt"; session: string; ref: string; promptId: string }
  | { event: "tell-drop"; session: string; ref: string; outcome: string }
  | { event: "tell-gap"; session: string; turn: string }
  | { event: "tell-start"; session: string; ref: string; turn: string; promptId?: string }
  | { event: "tell-end"; session: string; turn: string; outcome: string }
  /** A prompt reached the session: one the person typed, or one the harness wrote, such as a sub-agent's return. */
  | { event: "prompt"; session?: string; by: "person" | "harness"; promptId?: string; turn?: string; ref?: string }
  /** The session's turn ended, with this much background work still running, `agents` naming its sub-agents. */
  | ({ event: "turn-end"; session?: string; turn?: string } & StillRunning)
  /** A permission request appeared, or a tool call finished: `request` names the call, `agent` its sub-agent. */
  | { event: "permission" | "tool-end"; session?: string; agent?: string; request: string }
  /** The harness confirmed a human permission prompt. The id distinguishes repeated prompts. */
  | { event: "permission-prompt"; session?: string; id: string };

type TellReadiness = "idle" | "working" | "permission" | "question" | "unknown" | "unavailable";

export interface Harness {
  prepare(request: SessionRequest): PreparedSession;
  tellRuntime?: {
    open(launch: string, artifactRoot: string, folder: string): string | undefined;
    close(launch: string, directory: string, folder: string, replay?: (kind: string, payload: string) => void): void;
    replay(launch: string, directory: string, folder: string, report: (kind: string, payload: string) => void): void;
    observesTurn(
      target: Pick<TellTarget, "launch" | "directory" | "occurrence" | "session" | "pane">,
      turn: string,
    ): Promise<boolean>;
  };
  /** A manual run: the session from launch to exit. */
  run(session: PreparedSession, io: SessionIo): Promise<SessionResult>;
  readHook(
    kind: HookKind,
    payload: unknown,
    matchTell?: (session: string, message: string, promptId?: string) => string | undefined,
  ): HookObservation | undefined;
  readTellReadiness(
    pane: string,
    foregroundActivityAt?: string,
    target?: TellTarget,
  ): TellReadiness | Promise<TellReadiness>;
  submitTell(target: TellTarget, attempt: { ref: string; message: string }): TellReceipt | Promise<TellReceipt>;
  /** The session a command runs inside, from the environment the harness gives its tool calls. */
  sessionId(env: Record<string, string | undefined>): string | undefined;
  /**
   * Starts a turn in the session with `message`, for a background command
   * that is about to exit. Returns why it could not, or null.
   */
  wake(session: string, message: string): string | null;
}

/** A session started in the foreground of the caller's terminal. */
export interface StartedSession {
  exited: Promise<number>;
  /** Ends the session and resolves once it has exited. */
  end(): Promise<void>;
}

const END_GRACE_MS = 5000;

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);

/** Starts a session with the caller's terminal as its output, and as its input unless it is one-shot. */
export function startSession({ argv, oneShot }: PreparedSession, io: Omit<SessionIo, "log">): StartedSession {
  const stdin = oneShot ? "ignore" : "inherit";
  const child = Bun.spawn(argv, { cwd: io.cwd, env: io.env, stdio: [stdin, "inherit", "inherit"] });
  return {
    exited: child.exited,
    async end() {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), END_GRACE_MS);
      await child.exited;
      clearTimeout(killer);
    },
  };
}

/**
 * The hooks a supervised session runs, by the event each harness fires. The
 * command text is the same for every launch: the task and step come from the
 * environment, and Codex asks the person to trust a hook again whenever any
 * field of its definition changes.
 */
const HOOK_EVENTS = {
  prompt: "UserPromptSubmit",
  "turn-end": "Stop",
  permission: "PermissionRequest",
  "tool-end": "PostToolUse",
} satisfies Record<Exclude<HookKind, "permission-prompt" | `tell-${string}`>, string>;
const PERMISSION_NOTIFICATION = "permission_prompt";
const hookCommand = (kind: HookKind) => `keylight step event ${kind}`;
const HOOK_TIMEOUT_S = 30;

/** Where a harness keeps its configuration and sessions, when set away from its default place. */
export const HARNESS_HOME_VARS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/** Names the harness of a supervised session to the keylight commands it and its hooks run. */
const HARNESS_VAR = "KEYLIGHT_HARNESS";

const HOOK_KINDS = Object.keys(HOOK_EVENTS) as (keyof typeof HOOK_EVENTS)[];

export const hookKinds: HookKind[] = [
  ...HOOK_KINDS,
  "permission-prompt",
  "tell-prompt",
  "tell-start",
  "tell-end",
  "tell-gap",
  "tell-drop",
  "tell-readiness",
];

export const isHookKind = (kind: string): kind is HookKind => hookKinds.includes(kind as HookKind);

/** The parts of a hook payload either harness sends that keylight reads. */
interface HookPayload {
  session_id?: unknown;
  prompt?: unknown;
  prompt_id?: unknown;
  turn_id?: unknown;
  outcome?: unknown;
  background_tasks?: unknown;
  agent_id?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  notification_type?: unknown;
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/** Both harnesses name the session in the payload's `session_id`; for Codex it is the thread id. */
const sessionOf = (payload: HookPayload) => {
  const session = text(payload.session_id);
  return session ? { session } : {};
};

/**
 * Names a tool call by its tool and a hash of its input, since nothing else
 * links a permission request to the tool call that follows its approval.
 * Codex adds the model's reason to a request's input as `description`, which
 * its finished call lacks, so that field is left out.
 */
function requestOf(payload: HookPayload): { agent?: string; request: string } {
  const { description: _reason, ...input } = (payload.tool_input ?? {}) as Record<string, unknown>;
  const agent = text(payload.agent_id);
  const request = `${text(payload.tool_name) ?? "tool"}·${Bun.hash(JSON.stringify(input)).toString(36)}`;
  return { ...(agent && { agent }), request };
}

/** Reads a hook with what differs between the harnesses: who wrote a prompt, and the background work at a turn end. */
function hookReader(
  writtenBy: (prompt: string) => "person" | "harness",
  stillRunning: (payload: HookPayload) => StillRunning,
  permissionNotification = false,
): Harness["readHook"] {
  return (kind, raw) => {
    const payload = (raw ?? {}) as HookPayload;
    if (
      kind !== "prompt" &&
      kind !== "turn-end" &&
      kind !== "permission-prompt" &&
      kind !== "permission" &&
      kind !== "tool-end"
    )
      return;
    const session = sessionOf(payload);
    if (kind === "prompt") return { event: kind, ...session, by: writtenBy(text(payload.prompt) ?? "") };
    if (kind === "turn-end") return { event: kind, ...session, ...stillRunning(payload) };
    if (kind === "permission-prompt") {
      if (permissionNotification && payload.notification_type === PERMISSION_NOTIFICATION)
        return { event: kind, ...session, id: crypto.randomUUID() };
      return undefined;
    }
    return { event: kind, ...session, ...requestOf(payload) };
  };
}

/**
 * How Claude Code opens a prompt it writes itself, when a sub-agent or a
 * background command returns. Nothing documents these, so a message they miss
 * reads as the person's for tracking the session's turn.
 */
const CLAUDE_WRITES = ["<task-notification>", "<agent-message "];

const readClaudeHook = hookReader(
  (prompt) => (CLAUDE_WRITES.some((opening) => prompt.startsWith(opening)) ? "harness" : "person"),
  // Lists each sub-agent and background command still running when the main agent's turn ends.
  ({ background_tasks }) => {
    const tasks: unknown[] = Array.isArray(background_tasks) ? background_tasks : [];
    const agents = tasks.flatMap((task) => {
      const { type, id } = (task ?? {}) as { type?: unknown; id?: unknown };
      const agent = text(id);
      return type === "subagent" && agent ? [agent] : [];
    });
    return { background: tasks.length, ...(agents.length && { agents }) };
  },
  true,
);

// Codex fires no prompt hook for a sub-agent's return, and lists no background work at a turn end.
const readCodexHook = hookReader(
  () => "person",
  () => ({ background: 0 }),
);

/** Claude Code's one-shot call that proposes a task name. */
export function namingCommand(prompt: string): string[] {
  return ["claude", "-p", prompt, "--model", "haiku"];
}

/** The two read tools of the Linear connector keylight reads a ticket with, as each harness names them. */
export const LINEAR_TOOLS = {
  claude: { issue: "mcp__plugin_linear_linear__get_issue", comments: "mcp__plugin_linear_linear__list_comments" },
  codex: { server: "linear", issue: "get_issue", comments: "list_comments" },
};

function linearReadOnlySettings(...readTools: string[]): string {
  const block = { type: "command", command: "echo 'keylight reads Linear only' >&2; exit 2" };
  return JSON.stringify({
    disableAllHooks: false,
    hooks: { PreToolUse: [{ matcher: `^(?!(${readTools.join("|")})$)`, hooks: [block] }] },
  });
}

/**
 * A one-shot session that reads a ticket through the harness's Linear
 * connector. Claude Code gets no built-in tools, and a hook blocks every tool
 * but the two read tools, which outranks anything the person's own settings
 * allow. The same settings keep hooks on over the person's own settings, so
 * only a managed policy can lift the block. Codex runs read-only and limits
 * its Linear server to the two read tools; its other servers keep the
 * person's own approvals. Claude Code's limit on a tool result is raised far
 * past its default, so a long ticket arrives whole.
 */
export function linearCommand(
  harness: Launch["harness"],
  prompt: string,
): { argv: string[]; env: Record<string, string> } {
  if (harness === "claude") {
    const { issue, comments } = LINEAR_TOOLS.claude;
    return {
      argv: [
        "claude",
        "-p",
        prompt,
        "--model",
        "haiku",
        "--output-format",
        "stream-json",
        "--verbose",
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        `${issue} ${comments}`,
        "--settings",
        linearReadOnlySettings(issue, comments),
      ],
      env: { MAX_MCP_OUTPUT_TOKENS: "500000" },
    };
  }
  const { server, issue, comments } = LINEAR_TOOLS.codex;
  return {
    argv: [
      "codex",
      "exec",
      "--json",
      "-s",
      "read-only",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="low"',
      "-c",
      `mcp_servers.${server}.enabled_tools=["${issue}","${comments}"]`,
      prompt,
    ],
    env: {},
  };
}

/**
 * Claude Code's own settings for sub-agents. The force flag makes the model
 * apply even when the session names another one on a dispatch, so the profile
 * decides, not the session.
 */
function subagentEnv(launch: Launch): Record<string, string> {
  if (!launch.subagents) return {};
  const env: Record<string, string> = {};
  if (launch.subagents.model) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = launch.subagents.model;
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = "1";
  }
  if (launch.subagents.effort) env.CLAUDE_CODE_SUBAGENT_EFFORT = launch.subagents.effort;
  return env;
}

export function sessionLabel({
  launch,
  mode,
  resume,
  supervised,
}: Pick<SessionRequest, "launch" | "mode" | "resume" | "supervised">): string {
  const parts = [launch.harness, launch.model, launch.effort, supervised && mode === "headless" ? "autonomous" : mode];
  if (launch.harness === "claude" && (launch.subagents?.model || launch.subagents?.effort))
    parts.push(`sub-agents ${[launch.subagents?.model, launch.subagents?.effort].filter(Boolean).join(" · ")}`);
  if (resume) parts.push("resuming");
  return parts.filter(Boolean).join(" · ");
}

function openingMessage(invocation: string, { parts }: Opening): string {
  return [invocation, ...parts].join("\n\n");
}

function claudeHooks() {
  const hook = (kind: HookKind, matcher?: string) => [
    { ...(matcher && { matcher }), hooks: [{ type: "command", command: hookCommand(kind) }] },
  ];
  const hooks = Object.fromEntries(HOOK_KINDS.map((kind) => [HOOK_EVENTS[kind], hook(kind)]));
  // A tool call that fails, such as a command exiting nonzero, fires this in place of PostToolUse.
  return {
    ...hooks,
    PostToolUseFailure: hook("tool-end"),
    Notification: hook("permission-prompt", PERMISSION_NOTIFICATION),
  };
}

/**
 * The session's one settings object. It grants the task folder through
 * settings because `--add-dir` makes Claude Code ask to trust a folder outside
 * a temporary directory, which no permission mode answers. Claude Code keeps
 * only the last `--settings` it is given, so the grant and the hooks travel
 * together, and a resumed session needs the grant again.
 */
function claudeSettings({ folder, supervised }: SessionRequest): string {
  return JSON.stringify({
    permissions: { additionalDirectories: [folder] },
    ...(supervised && { hooks: claudeHooks() }),
  });
}

/** A one-shot session takes no input and exits at the end of its turn: a manual run's headless step. */
const isOneShot = ({ mode, supervised }: SessionRequest) => mode === "headless" && !supervised;

/** What a supervised session's keylight commands read to know their harness. */
const harnessEnv = ({ supervised, launch }: SessionRequest): Record<string, string> =>
  supervised ? { [HARNESS_VAR]: launch.harness } : {};

/** How the session reports and is permitted: its output when one-shot, its hooks when supervised. */
function claudeSessionFlags(request: SessionRequest): string[] {
  const { mode, launch, supervised } = request;
  const flags = isOneShot(request) ? ["--output-format", "stream-json", "--verbose"] : [];
  flags.push("--settings", claudeSettings(request));
  if (supervised) flags.push("--plugin-dir", CLAUDE_TELL_MOD);
  const permissions = launch.permissions ?? (mode === "headless" ? "auto" : undefined);
  if (permissions) flags.push("--permission-mode", permissions);
  return flags;
}

const isSettingsArg = (arg: string) => arg === "--settings" || arg.startsWith("--settings=");

function claudeLaunchProblem({ launch, step }: SessionRequest): string | undefined {
  const args = launch.args ?? [];
  const end = args.indexOf("--");
  if ((end === -1 ? args : args.slice(0, end)).some(isSettingsArg))
    return `Claude Code argument --settings conflicts with keylight's own settings for "${step}". In the Keylight profile, remove it from args and put those settings in your Claude Code settings files.`;
}

function prepareClaude(request: SessionRequest): PreparedSession {
  const { step, task, launch, start, resume } = request;
  const oneShot = isOneShot(request);
  const id = resume?.id ?? crypto.randomUUID();
  // The message comes first: a flag in the profile's args that takes several values would swallow it.
  const argv = start
    ? ["claude", ...(oneShot ? ["-p"] : []), openingMessage(`/${start.skill}`, start), "--session-id", id]
    : ["claude", "--resume", id, ...(resume.message ? [resume.message] : [])];
  argv.push(...claudeSessionFlags(request));
  if (launch.model) argv.push("--model", launch.model);
  if (launch.effort) argv.push("--effort", launch.effort);
  if (start) argv.push("--name", `${task} · ${step}`);
  const launchProblem = claudeLaunchProblem(request);
  if (!launchProblem) argv.push(...(launch.args ?? []));
  return {
    argv,
    env: { ...subagentEnv(launch), ...harnessEnv(request) },
    id,
    label: sessionLabel(request),
    oneShot,
    ...(launchProblem && { launchProblem }),
  };
}

/** The parts of a stream-json event this code reads. */
interface StreamEvent {
  type?: string;
  parent_tool_use_id?: string | null;
  message?: { content?: ContentBlock[] };
  is_error?: boolean;
  result?: unknown;
  subtype?: string;
}

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

/** The complete lines of a stream, each chunk copied to `raw` as it arrives. */
async function* lines(stream: ReadableStream<Uint8Array>, raw: FileSink): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    raw.write(chunk);
    buffer += decoder.decode(chunk, { stream: true });
    const complete = buffer.split("\n");
    buffer = complete.pop() ?? "";
    yield* complete;
  }
}

function parseEvent(line: string): StreamEvent | null {
  try {
    const event: unknown = JSON.parse(line);
    return typeof event === "object" && event !== null ? (event as StreamEvent) : null;
  } catch {
    return null;
  }
}

function toolLine(name: string, input: Record<string, unknown>): string {
  const detail =
    input.description ?? input.command ?? input.file_path ?? input.pattern ?? input.skill ?? input.prompt ?? "";
  return `  ${name}  ${String(detail).split("\n")[0]!.slice(0, 110)}`;
}

/** Prints what the session itself says and does; its sub-agents' events stay in the log. */
function show(event: StreamEvent) {
  if (event.type !== "assistant" || event.parent_tool_use_id) return;
  for (const block of event.message?.content ?? []) {
    if (block.type === "text" && block.text?.trim()) console.log(`\n${block.text.trim()}`);
    if (block.type === "tool_use") console.log(dim(toolLine(String(block.name), block.input ?? {})));
  }
}

/** Runs a headless Claude Code session, printing its progress. Returns why it failed, or null. */
async function streamHeadless(argv: string[], io: SessionIo, log: string): Promise<string | null> {
  const child = Bun.spawn(argv, { cwd: io.cwd, env: io.env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const raw = Bun.file(log).writer();
  let failed: string | undefined;
  let finished = false;
  for await (const line of lines(child.stdout, raw)) {
    const event = parseEvent(line);
    if (!event) continue;
    show(event);
    if (event.type !== "result") continue;
    finished = true;
    if (event.is_error) failed = String(event.result ?? event.subtype ?? "the session reported an error");
  }
  await raw.end();
  const code = await child.exited;
  if (failed) return failed;
  if (code !== 0) return `the session exited with status ${code}`;
  return finished ? null : "the session ended without a result";
}

function droppedTell(
  session: string | undefined,
  message: string,
  outcome: unknown,
  matchTell: Parameters<Harness["readHook"]>[2],
): HookObservation | undefined {
  const ref = session && matchTell?.(session, message);
  if (session && ref && typeof outcome === "string") return { event: "tell-drop", session, ref, outcome };
}

const claude: Harness = {
  prepare: prepareClaude,
  tellRuntime: {
    open: openClaudeTellDirectory,
    close: closeClaudeTellDirectory,
    replay: replayClaudeReports,
    observesTurn: async (target, turn) => (await sampleClaude(target, turn)) === "working",
  },
  readHook(kind, raw, matchTell) {
    const payload = (raw ?? {}) as HookPayload;
    const session = text(payload.session_id);
    const turn = text(payload.turn_id);
    const outcome = text(payload.outcome);
    if (kind === "tell-end" && session && turn && outcome) return { event: kind, session, turn, outcome };
    const message = text(payload.prompt) ?? "";
    if (kind === "tell-drop") return droppedTell(session, message, payload.outcome, matchTell);
    const promptId = text(payload.prompt_id);
    if (kind === "tell-prompt" && session && promptId) {
      const ref = matchTell?.(session, message);
      if (ref) return { event: kind, session, ref, promptId };
    }
    if (kind === "prompt" && session && promptId && matchTell?.(session, message))
      return { event: kind, session, promptId, by: "person" };
    const ref = kind === "tell-start" && session && promptId && matchTell?.(session, message, promptId);
    if (kind === "tell-start" && session && turn && ref) return { event: kind, session, turn, ref, promptId };
    return readClaudeHook(kind, raw);
  },
  readTellReadiness: (_pane, _activity, target) => sampleClaude(target),
  submitTell: offerClaude,
  sessionId: (env) => env.CLAUDE_CODE_SESSION_ID || undefined,
  // A background command's exit starts a turn by itself.
  wake: () => null,
  async run(session, io) {
    if (!session.oneShot) {
      await startSession(session, io).exited;
      return {};
    }
    const log = io.log();
    const failed = await streamHeadless(session.argv, io, log);
    if (!failed) return {};
    const details = [`Log:  ${log}`, `Inspect:  cd ${io.cwd} && claude --resume ${session.id}`];
    return { problem: { problem: failed, details } };
  },
};

/** Hooks as `-c` overrides, one per event in a fixed order: Codex keys its trust by event and position. */
function codexHooks(): string[] {
  return HOOK_KINDS.flatMap((kind) => [
    "-c",
    `hooks.${HOOK_EVENTS[kind]}=[{hooks=[{type="command",command="${hookCommand(kind)}",timeout=${HOOK_TIMEOUT_S}}]}]`,
  ]);
}

const APPROVE_FOR_ME = "--approve-for-me";

export const isCodexSandbox = (mode: string | undefined): boolean =>
  mode === "read-only" || mode === "workspace-write" || mode === "danger-full-access";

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

function conflictingCodexArg(args: string[]): string | undefined {
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    const [option] = arg.split("=", 1);
    if (CODEX_PERMISSION_OPTIONS.has(option!) || /^-[as]/.test(arg)) return arg;
    const separate = arg === "-c" || arg === "--config";
    const config = separate ? args[i + 1] : /^(?:-c=?|--config=)(.*)$/.exec(arg)?.[1];
    const key = config
      ?.split(/[.=]/, 1)[0]
      ?.trim()
      .replace(/^["']|["']$/g, "");
    if (key && CODEX_PERMISSION_KEYS.has(key)) return separate ? `${arg} ${config}` : arg;
  }
}

function codexLaunchProblem({ launch, step }: SessionRequest): string | undefined {
  const conflict = conflictingCodexArg(launch.args ?? []);
  if (conflict)
    return `Codex argument ${JSON.stringify(conflict)} conflicts with keylight's permission settings for "${step}". In the Keylight profile, remove it from args and use permissions to select an explicit sandbox.`;
}

function codexPermissionFlags({ launch, mode, supervised }: SessionRequest): string[] {
  if (launch.permissions == null) return [APPROVE_FOR_ME];
  return ["-s", launch.permissions, ...(supervised && mode === "headless" ? ["-a", "never"] : [])];
}

function prepareCodex(request: SessionRequest): PreparedSession {
  const { folder, launch, start, resume } = request;
  const oneShot = isOneShot(request);
  const argv = oneShot ? ["codex", "exec"] : resume ? ["codex", "resume"] : ["codex"];
  if (launch.model) argv.push("-m", launch.model);
  if (launch.effort) argv.push("-c", `model_reasoning_effort="${launch.effort}"`);
  argv.push(...codexPermissionFlags(request), ...(request.supervised ? codexHooks() : []));
  const launchProblem = codexLaunchProblem(request);
  argv.push("--add-dir", folder, ...(launchProblem ? [] : (launch.args ?? [])));
  if (start) argv.push(openingMessage(`Run the \`${start.skill}\` skill.`, start));
  else argv.push(resume.id, ...(resume.message ? [resume.message] : []));
  // Codex takes no sub-agent settings.
  return {
    argv,
    env: harnessEnv(request),
    id: resume?.id,
    label: sessionLabel(request),
    oneShot,
    ...(launchProblem && { launchProblem }),
  };
}

/** Checks that the session can launch, including Codex support for automatic review when selected. */
export function sessionStartupProblem(
  session: PreparedSession,
  io: { cwd: string; env: NodeJS.ProcessEnv },
): string | undefined {
  if (session.launchProblem) return session.launchProblem;
  const program = session.argv[0]!;
  const subcommand = session.argv[1];
  const binary = Bun.which(program, { PATH: io.env.PATH, cwd: io.cwd });
  if (!binary) return `\`${program}\` is not on PATH.`;
  if (program !== "codex" || !session.argv.includes(APPROVE_FOR_ME)) return;
  const command = [program, ...(subcommand === "exec" || subcommand === "resume" ? [subcommand] : [])];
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
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const dayDir = (day: Date) =>
    join(
      home,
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

const codex: Harness = {
  prepare: prepareCodex,
  readHook(kind, raw, matchTell) {
    const observed = readCodexHook(kind, raw);
    const payload = (raw ?? {}) as HookPayload;
    const turn = text(payload.turn_id);
    if (turn && observed?.event === "turn-end") return { ...observed, turn };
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
    // Escape can interrupt a Codex turn without a Stop hook. Its native idle update follows that turn's activity.
    const interrupted =
      status.state === "idle" && Date.parse(status.updated_at ?? "") > Date.parse(foregroundActivityAt);
    return interrupted ? "idle" : "working";
  },
  submitTell: (target, attempt) => queueCodex(target.session, attempt.message),
  sessionId: (env) => env.CODEX_THREAD_ID || undefined,
  wake: (thread, message) => queueCodex(thread, message).problem ?? null,
  async run(session, io) {
    const launched = new Date();
    const code = await startSession(session, io).exited;
    if (session.oneShot) return code === 0 ? {} : { problem: { problem: `the session exited with status ${code}` } };
    return session.id ? {} : { id: codexSessionSince(io.cwd, launched) };
  },
};

export const HARNESSES: Record<Launch["harness"], Harness> = { claude, codex };

/** The harness session a command runs inside, as the harness names it to its tool calls, or undefined outside one. */
export function currentSession(env: Record<string, string | undefined>) {
  for (const name of ["codex", "claude"] as const) {
    const harness = HARNESSES[name];
    const id = harness.sessionId(env);
    if (id) return { name, harness, id, key: `${name}:${id}` };
  }
  return undefined;
}

/** The harness of the supervised session a command runs in, or undefined outside one. */
export function stepHarness(env: Record<string, string | undefined>): Harness | undefined {
  const name = env[HARNESS_VAR] ?? "";
  return Object.hasOwn(HARNESSES, name) ? HARNESSES[name as Launch["harness"]] : undefined;
}
