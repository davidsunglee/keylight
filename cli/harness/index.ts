// The runner selects a harness here. Each adapter owns its launch flags, hook interpretation and tell delivery.
import type { Launch } from "../settings";
import { claude } from "./claude";
import { APPROVE_FOR_ME, codex } from "./codex";
import { HARNESS_VAR, type Harness, type PreparedSession } from "./session";

export { namingCommand } from "./claude";
export { isCodexSandbox } from "./codex";
export { hookKinds, isHookKind } from "./hooks";
export {
  type Harness,
  type PreparedSession,
  type Problem,
  type SessionRequest,
  type StartedSession,
  sessionLabel,
  startSession,
} from "./session";
/** Where a harness keeps its configuration and sessions, when set away from its default place. */
export const HARNESS_HOME_VARS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/** The two read tools of the Linear connector keylight reads a ticket with, as each harness names them. */
export const LINEAR_TOOLS = {
  claude: { issue: "mcp__plugin_linear_linear__get_issue", comments: "mcp__plugin_linear_linear__list_comments" },
  codex: { server: "linear", issue: "get_issue", comments: "list_comments" },
};

function linearReadOnlySettings(...readTools: string[]): string {
  const block = { type: "command", command: "echo 'keylight reads Linear only' >&2; exit 2" };
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher: `^(?!(${readTools.join("|")})$)`, hooks: [block] }] },
  });
}

/**
 * A one-shot session that reads a ticket through the harness's Linear
 * connector. Claude Code gets no built-in tools, and a hook blocks every tool
 * but the two read tools, which outranks anything the person's own settings
 * allow. A person who turns off all hooks turns this one off too, rather
 * than have keylight run hooks they disabled. Codex runs read-only and limits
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
