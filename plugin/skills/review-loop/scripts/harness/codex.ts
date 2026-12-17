import { homedir } from "node:os";
import { join } from "node:path";
import { type HeadlessProvider, hasSessionFile, jsonLines, type ModelChoice, text } from "./headless";

export function codexModelArgs({ model, effort }: ModelChoice): string[] {
  return [...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])];
}

function failure(event: Record<string, unknown>): string | undefined {
  if (event.type === "error") return text(event.message);
  if (event.type === "turn.failed") return text((event.error as { message?: unknown } | undefined)?.message);
}

/** `codex exec --json` reports its thread as an event and writes the final message to the output file. */
export const codexHeadless: HeadlessProvider = {
  program: ["codex", "exec"],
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
    const problem = events.map(failure).findLast(Boolean);
    if (problem) return { conversation, problem };
    if (!output?.trim()) return { conversation, problem: "Codex wrote no final message" };
    return { conversation, result: output };
  },
  conversationExists: (id, env) =>
    hasSessionFile(env.CODEX_HOME || join(homedir(), ".codex"), "sessions/**/*-ID.jsonl", id),
};
