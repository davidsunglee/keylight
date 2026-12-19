// Harness mechanics shared by the review-loop runtime and Keylight's CLI: the
// flags each harness takes, the processes and Rex panes it runs in, and what
// its hooks report. Callers bring their own policy; nothing here decides what
// a session may do.
import { claudeHeadless } from "./claude";
import { codexHeadless } from "./codex";
import type { HeadlessProvider } from "./headless";

export { claudeConversationArgs, claudeModelArgs } from "./claude";
export { CODEX_QUESTION_TOOL_KEY, CODEX_QUESTION_TOOL_OFF, codexModelArgs } from "./codex";
export { type Conversation, conversationId, type HeadlessRun } from "./headless";
export {
  claudeHookSettings,
  codexHookArgs,
  type HookPayload,
  type NativeHarness,
  readTopLevelHook,
  type TellCarrier,
  TOP_LEVEL_HOOK_EVENTS,
  type TopLevelHookKind,
  tellCarrier,
  tellContextOutput,
  text,
} from "./hooks";
export { processAlive, type StartedProcess, startProcess } from "./process";
export { closePane, openPane, type PaneSplit, PROGRAM_APP, paneRunning, programStatus, typeLine } from "./rex";
export { REX_SESSION_VARS } from "./rex-env";

export const HEADLESS: Record<"claude" | "codex", HeadlessProvider> = { claude: claudeHeadless, codex: codexHeadless };
