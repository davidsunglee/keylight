import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Conversation,
  type HeadlessProvider,
  hasSessionFile,
  jsonLines,
  type ModelChoice,
  text,
} from "./headless";

export function claudeModelArgs({ model, effort }: ModelChoice): string[] {
  return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
}

/** Claude Code takes a new conversation's id before launch, so a resume never has to discover it. */
export function claudeConversationArgs(conversation: Conversation): string[] {
  return "start" in conversation ? ["--session-id", conversation.start] : ["--resume", conversation.resume];
}

/** Print mode answers with one JSON result whose structured output follows the schema. */
export const claudeHeadless: HeadlessProvider = {
  program: ["claude"],
  efforts: ["low", "medium", "high", "xhigh", "max"],
  namesConversation: true,
  // The prompt comes first: a flag that takes several values would swallow it.
  args: ({ prompt, choice, conversation, schema }) => [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--json-schema",
    readFileSync(schema, "utf8"),
    ...(conversation ? claudeConversationArgs(conversation) : []),
    ...claudeModelArgs(choice),
  ],
  read(log) {
    const result = jsonLines(log).findLast((event) => event.type === "result");
    if (!result) return { problem: "Claude Code ended without a result" };
    const conversation = text(result.session_id);
    if (result.is_error !== false || result.subtype !== "success")
      return { conversation, problem: text(result.result) ?? `Claude Code reported ${String(result.subtype)}` };
    if (result.structured_output === undefined)
      return { conversation, problem: "Claude Code returned no structured output" };
    return { conversation, result: `${JSON.stringify(result.structured_output, null, 2)}\n` };
  },
  conversationExists: (id, env) =>
    hasSessionFile(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects/*/ID.jsonl", id),
};
