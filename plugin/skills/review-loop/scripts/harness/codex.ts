import { homedir } from "node:os";
import { join } from "node:path";
import { type HeadlessProvider, hasSessionFile, jsonLines, type ModelChoice, text } from "./headless";

/** The config table that controls Codex's structured-question tools, sync and async alike. */
export const CODEX_QUESTION_TOOL_KEY = "tools.experimental_request_user_input";
/** The override that removes both structured-question tools from a Codex session. */
export const CODEX_QUESTION_TOOL_OFF = ["-c", `${CODEX_QUESTION_TOOL_KEY}.enabled=false`];

export function codexModelArgs({ model, effort }: ModelChoice): string[] {
  return [...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
}

/**
 * The failure an event reports. Codex reports a dropped stream it retries as
 * an `error`, so an error a later completed turn follows was recovered from;
 * a failed turn stays failed.
 */
function failure(event: Record<string, unknown>, recovered: boolean): string | undefined {
  if (event.type === "error" && !recovered) return text(event.message);
  if (event.type === "turn.failed") return text((event.error as { message?: unknown } | undefined)?.message);
  return undefined;
}

/** `codex exec --json` reports its thread as an event and writes the final message to the output file. */
export const codexHeadless: HeadlessProvider = {
  efforts: ["none", "minimal", "low", "medium", "high", "xhigh"],
  namesConversation: false,
  // Every flag stays on `exec`, ahead of `resume`, whose own option set is narrower.
  args: ({ prompt, choice, conversation, schema, output }) => [
    "--json",
    ...codexModelArgs(choice),
    "--output-schema",
    schema,
    "-o",
    output,
    ...(conversation && "resume" in conversation ? ["resume", conversation.resume] : []),
    prompt,
  ],
  read(log, output) {
    const events = jsonLines(log);
    const conversation = text(events.find((event) => event.type === "thread.started")?.thread_id);
    const completed = events.findLastIndex((event) => event.type === "turn.completed");
    const problem = events.map((event, i) => failure(event, i < completed)).findLast(Boolean);
    if (problem) return { conversation, problem };
    if (!output?.trim()) return { conversation, problem: "Codex wrote no final message" };
    return { conversation, result: output };
  },
  conversationExists: (id, env) =>
    hasSessionFile(env.CODEX_HOME || join(homedir(), ".codex"), "sessions/**/*-ID.jsonl", id),
};
