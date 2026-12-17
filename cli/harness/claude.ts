import type { FileSink } from "bun";
import { claudeConversationArgs, claudeModelArgs } from "../../plugin/skills/review-loop/scripts/harness";
import {
  CLAUDE_TELL_MOD,
  closeClaudeTellDirectory,
  offerClaude,
  openClaudeTellDirectory,
  replayClaudeReports,
  sampleClaude,
} from "../claude-tell";
import type { LaunchSettings } from "../settings";
import type { HookObservation } from "../step-progress";
import {
  HOOK_EVENTS,
  HOOK_KINDS,
  type HookPayload,
  hookCommand,
  hookReader,
  PERMISSION_NOTIFICATION,
  text,
  turnHookOf,
} from "./hooks";
import type { HookKind, SessionIo } from "./session";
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

const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);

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

/** Claude Code's one-shot call that proposes a task name. */
export function namingCommand(prompt: string): string[] {
  return ["claude", "-p", prompt, "--model", "haiku"];
}

/**
 * Claude Code's own settings for sub-agents. The force flag makes the model
 * apply even when the session names another one on a dispatch, so the profile
 * decides, not the session.
 */
function subagentEnv(launch: LaunchSettings): Record<string, string> {
  if (!launch.subagents) return {};
  const env: Record<string, string> = {};
  if (launch.subagents.model) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = launch.subagents.model;
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = "1";
  }
  if (launch.subagents.effort) env.CLAUDE_CODE_SUBAGENT_EFFORT = launch.subagents.effort;
  return env;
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
    PostToolBatch: hook("tool-batch"),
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
    ? [
        "claude",
        ...(oneShot ? ["-p"] : []),
        openingMessage(`/${start.skill}`, start),
        ...claudeConversationArgs({ start: id }),
      ]
    : ["claude", ...claudeConversationArgs({ resume: id }), ...(resume.message ? [resume.message] : [])];
  argv.push(...claudeSessionFlags(request), ...claudeModelArgs(launch));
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

/** Claude Code names a turn by the prompt it is processing, which its prompt, tool and Stop hooks all report. */
function namedByPrompt(observed: HookObservation | undefined, promptId: string | undefined) {
  const named = observed?.event === "prompt" || observed?.event === "turn-end" || observed?.event === "tool-end";
  return named && promptId ? { ...observed, promptId } : observed;
}

/** Claude Code saves a hook's context over 10,000 characters to a file and shows the model a preview. */
const CLAUDE_CONTEXT_LIMIT = 10_000;

function claudeTurnHook(kind: HookKind, raw: unknown) {
  const payload = (raw ?? {}) as HookPayload & { prompt_id?: unknown };
  const tasks = payload.background_tasks;
  const background = Array.isArray(tasks) && tasks.length > 0;
  const hook = kind === "tool-batch" ? "tool" : kind === "turn-end" && !background ? "stop" : undefined;
  return turnHookOf({ ...payload, turn: payload.prompt_id }, hook, { unit: "utf16", limit: CLAUDE_CONTEXT_LIMIT });
}

export const claude: Harness = {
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
    const promptId = text(payload.prompt_id);
    if (kind === "tell-end" && session && turn && outcome)
      return { event: kind, session, turn, outcome, ...(promptId && { promptId }) };
    const message = text(payload.prompt) ?? "";
    if (kind === "tell-drop") return droppedTell(session, message, payload.outcome, matchTell);
    if (kind === "tell-prompt" && session && promptId) {
      const ref = matchTell?.(session, message);
      if (ref) return { event: kind, session, ref, promptId };
    }
    if (kind === "prompt" && session && promptId && matchTell?.(session, message))
      return { event: kind, session, promptId, by: "person" };
    const ref = kind === "tell-start" && session && promptId && matchTell?.(session, message, promptId);
    if (kind === "tell-start" && session && turn && ref) return { event: kind, session, turn, ref, promptId };
    return namedByPrompt(readClaudeHook(kind, raw), promptId);
  },
  readTellReadiness: (_pane, _activity, target) => sampleClaude(target),
  submitTell: offerClaude,
  turnHook: claudeTurnHook,
  contextOutput(hook, message) {
    const hookEventName = hook === "tool" ? "PostToolBatch" : "Stop";
    return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: message } });
  },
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
