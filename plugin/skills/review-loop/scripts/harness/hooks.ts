// A native harness's hook payloads, read once into the few facts both
// harnesses report alike: which top-level turn a hook fired in, the files a
// tool call wrote, and how a turn ended. Sub-agents' hooks carry an agent id
// and are never read as their parent's.

export type NativeHarness = "claude" | "codex";

/** The parts of a hook payload either harness sends that keylight reads. */
export interface HookPayload {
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
  stop_hook_active?: unknown;
}

export const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export type TopLevelHookKind = "prompt" | "tool-end" | "tool-batch" | "turn-end" | "interrupt";

/**
 * The event each harness fires for each kind. Claude Code has no hook for an
 * interrupted turn, and passes context after a batch of tool calls; Codex
 * passes it after each one.
 */
export const TOP_LEVEL_HOOK_EVENTS: Record<NativeHarness, Partial<Record<TopLevelHookKind, string>>> = {
  claude: { prompt: "UserPromptSubmit", "tool-end": "PostToolUse", "tool-batch": "PostToolBatch", "turn-end": "Stop" },
  codex: { prompt: "UserPromptSubmit", "tool-end": "PostToolUse", "turn-end": "Stop", interrupt: "Interrupt" },
};

/** A hook of the session's own agent, in a turn named as its harness names it: Claude Code by prompt, Codex by turn. */
export type TopLevelHook = { session: string; turn: string } & (
  | { event: "prompt"; prompt?: string }
  | { event: "tool-end"; written: string[] }
  | { event: "tool-batch" }
  /** The turn ended with this much background work still running, which a later turn picks up. */
  | { event: "turn-end"; background: number }
  | { event: "interrupt" }
);

const CLAUDE_WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** The files a finished tool call wrote, as its input names them. */
function writtenFiles(harness: NativeHarness, payload: HookPayload): string[] {
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  if (harness === "claude") {
    const path = text(input.file_path) ?? text(input.notebook_path);
    return CLAUDE_WRITERS.has(text(payload.tool_name) ?? "") && path ? [path] : [];
  }
  if (payload.tool_name !== "apply_patch") return [];
  const patch = text(input.command) ?? text(input.input) ?? "";
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)].map((match) => match[1]!.trim());
}

/** The hook as its top-level agent reports it, or undefined for a sub-agent's or one naming no session and turn. */
export function readTopLevelHook(
  harness: NativeHarness,
  kind: TopLevelHookKind,
  raw: unknown,
): TopLevelHook | undefined {
  const payload = (raw ?? {}) as HookPayload;
  const session = text(payload.session_id);
  const turn = text(harness === "claude" ? payload.prompt_id : payload.turn_id);
  if (payload.agent_id !== undefined || !session || !turn) return undefined;
  const at = { session, turn };
  if (kind === "tool-end") return { ...at, event: kind, written: writtenFiles(harness, payload) };
  if (kind === "turn-end") return { ...at, event: kind, background: backgroundTasks(payload) };
  if (kind === "prompt") return { ...at, event: kind, ...(text(payload.prompt) && { prompt: text(payload.prompt) }) };
  return { ...at, event: kind };
}

const backgroundTasks = ({ background_tasks: tasks }: HookPayload) => (Array.isArray(tasks) ? tasks.length : 0);

/**
 * A busy top-level turn's hook that can add context to the turn: after tool
 * calls, or a Stop that may continue the turn once, within what its harness
 * passes whole. Claude Code saves context over 10,000 characters to a file;
 * Codex spills about 2,500 tokens, which two bytes a token keeps under.
 */
export interface TellCarrier {
  hook: "tool" | "stop";
  session: string;
  turn: string;
  capacity: { unit: "utf16" | "utf8"; limit: number };
}

const CAPACITY: Record<NativeHarness, TellCarrier["capacity"]> = {
  claude: { unit: "utf16", limit: 10_000 },
  codex: { unit: "utf8", limit: 5_000 },
};

/**
 * Where a hook of the session's own agent can carry context into its busy
 * turn. A Stop already continued once carries none, nor does a Claude Code
 * Stop with background work, which ends the turn without the context.
 */
export function tellCarrier(harness: NativeHarness, kind: string, raw: unknown): TellCarrier | undefined {
  const payload = (raw ?? {}) as HookPayload;
  const tool = harness === "claude" ? kind === "tool-batch" : kind === "tool-end";
  const stop =
    kind === "turn-end" && payload.stop_hook_active !== true && (harness === "codex" || backgroundTasks(payload) === 0);
  if (!tool && !stop) return undefined;
  const session = text(payload.session_id);
  const turn = text(harness === "claude" ? payload.prompt_id : payload.turn_id);
  if (!session || !turn || payload.agent_id !== undefined) return undefined;
  return { hook: tool ? "tool" : "stop", session, turn, capacity: CAPACITY[harness] };
}

/** What a hook prints to add `message` to its turn's context: Codex continues a Stop by blocking it. */
export function tellContextOutput(harness: NativeHarness, hook: TellCarrier["hook"], message: string): string {
  if (harness === "codex" && hook === "stop") return JSON.stringify({ decision: "block", reason: message });
  const hookEventName = hook === "stop" ? "Stop" : harness === "claude" ? "PostToolBatch" : "PostToolUse";
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: message } });
}

/** Codex clamps a longer Interrupt hook timeout to this, and warns in the pane. */
const CODEX_INTERRUPT_HOOK_LIMIT_S = 3;

/**
 * Hooks as Codex `-c` overrides, one per event in a fixed order: Codex keys
 * its trust by event and position.
 */
export function codexHookArgs(commands: [event: string, command: string][], timeoutSeconds: number): string[] {
  return commands.flatMap(([event, command]) => {
    const timeout = event === "Interrupt" ? Math.min(timeoutSeconds, CODEX_INTERRUPT_HOOK_LIMIT_S) : timeoutSeconds;
    return ["-c", `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${timeout}}]}]`];
  });
}

/** Hooks as Claude Code settings: one command per event. */
export function claudeHookSettings(commands: [event: string, command: string][]) {
  return Object.fromEntries(commands.map(([event, command]) => [event, [{ hooks: [{ type: "command", command }] }]]));
}
