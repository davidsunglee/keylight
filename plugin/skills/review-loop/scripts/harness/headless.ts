/** The model and reasoning effort a harness session runs with; either left out takes the harness's own default. */
export interface ModelChoice {
  model?: string;
  effort?: string;
}

/** A conversation to start under an id chosen beforehand, or to resume by its id. */
export type Conversation = { start: string } | { resume: string };

export const conversationId = (conversation: Conversation) =>
  "start" in conversation ? conversation.start : conversation.resume;

/** One headless turn: a prompt whose final answer must match the schema file. */
export interface HeadlessTurn {
  prompt: string;
  choice: ModelChoice;
  /** Left out for a new conversation whose harness names it itself. */
  conversation?: Conversation;
  schema: string;
  /** Where a harness that writes its final message to a file writes it. */
  output: string;
}

/** What a finished headless process left behind, read from its log and output file. */
export interface HeadlessRun {
  conversation?: string;
  /** The final answer, as the bytes to keep. */
  result?: string;
  problem?: string;
}

export interface HeadlessProvider {
  /** The program and subcommand the arguments follow. */
  program: string[];
  efforts: readonly string[];
  /** Whether a new conversation takes an id chosen before launch. */
  namesConversation: boolean;
  args(turn: HeadlessTurn): string[];
  read(log: string, output: string | undefined): HeadlessRun;
  /** Whether the harness still keeps the conversation, so resuming it can pick up where it left off. */
  conversationExists(id: string, env: Record<string, string | undefined>): boolean;
}

type JsonObject = Record<string, unknown>;

/** The JSON objects among a log's lines; everything else the process wrote is skipped. */
export function jsonLines(log: string): JsonObject[] {
  return log.split("\n").flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return typeof value === "object" && value !== null && !Array.isArray(value) ? [value as JsonObject] : [];
    } catch {
      return [];
    }
  });
}

export const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** Whether a file matching `pattern` exists under `dir`. The id is one the runtime recorded, never a glob. */
export function hasSessionFile(dir: string, pattern: string, id: string): boolean {
  if (!/^[\w-]+$/.test(id)) return false;
  try {
    return !new Bun.Glob(pattern.replace("ID", id)).scanSync({ cwd: dir, onlyFiles: true }).next().done;
  } catch {
    return false;
  }
}
