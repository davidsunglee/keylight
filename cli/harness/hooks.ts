import type { StillRunning, TurnHook } from "../step-progress";
import type { Harness, HookKind } from "./session";
/**
 * The hooks a supervised session runs, by the event each harness fires. The
 * command text is the same for every launch: the task and step come from the
 * environment, and Codex asks the person to trust a hook again whenever any
 * field of its definition changes.
 */
export const HOOK_EVENTS = {
  prompt: "UserPromptSubmit",
  "turn-end": "Stop",
  permission: "PermissionRequest",
  "tool-end": "PostToolUse",
} satisfies Record<Exclude<HookKind, "permission-prompt" | "tool-batch" | `tell-${string}`>, string>;
export const PERMISSION_NOTIFICATION = "permission_prompt";
export const hookCommand = (kind: HookKind) => `keylight step event ${kind}`;
export const HOOK_KINDS = Object.keys(HOOK_EVENTS) as (keyof typeof HOOK_EVENTS)[];

export const hookKinds: HookKind[] = [
  ...HOOK_KINDS,
  "permission-prompt",
  "tool-batch",
  "tell-prompt",
  "tell-start",
  "tell-end",
  "tell-gap",
  "tell-drop",
  "tell-readiness",
];

export const isHookKind = (kind: string): kind is HookKind => hookKinds.includes(kind as HookKind);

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

/**
 * The busy top-level turn a hook fired in, named by `turn`, from the hook
 * that carries context after a tool call and from a Stop no hook has already
 * continued. A sub-agent's hook names its parent's turn, so it carries none.
 */
export function turnHookOf(
  payload: HookPayload & { turn?: unknown },
  hook: TurnHook["hook"] | undefined,
  capacity: TurnHook["capacity"],
): TurnHook | undefined {
  const session = text(payload.session_id);
  const turn = text(payload.turn);
  if (!hook || !session || !turn || payload.agent_id !== undefined) return undefined;
  if (hook === "stop" && payload.stop_hook_active === true) return undefined;
  return { hook, session, turn, capacity };
}

export const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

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
export function hookReader(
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
