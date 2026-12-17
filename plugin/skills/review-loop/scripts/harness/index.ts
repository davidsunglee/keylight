// Harness mechanics shared by the review-loop runtime and Keylight's CLI: the
// flags each harness takes and the processes it runs in. Callers bring their
// own policy; nothing here decides what a session may do.
import { claudeHeadless } from "./claude";
import { codexHeadless } from "./codex";
import type { HeadlessProvider } from "./headless";

export { claudeConversationArgs, claudeModelArgs } from "./claude";
export { codexModelArgs } from "./codex";
export { type Conversation, conversationId, type HeadlessRun } from "./headless";
export { processAlive, type StartedProcess, startProcess } from "./process";

export const HEADLESS: Record<"claude" | "codex", HeadlessProvider> = { claude: claudeHeadless, codex: codexHeadless };
