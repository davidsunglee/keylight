import type { Launch, Step } from "../settings";
import type { HookObservation, TellReceipt, TellTarget, TurnHook } from "../step-progress";

/** A new session's opening message: the skill to run, then the rest of the message in parts. */
interface Opening {
  skill: string;
  parts: string[];
}

/** A session to resume, and a message to give it first, if any. */
interface Resumption {
  id: string;
  message?: string;
}

export type SessionRequest = {
  step: string;
  task: string;
  folder: string;
  /** The step's own: "headless" means nobody answers its prompts. */
  mode: Step["mode"];
  launch: Launch;
  /** An ordinary session that reports through keylight's hooks, whatever the mode. */
  supervised?: boolean;
} & ({ start: Opening; resume?: never } | { resume: Resumption; start?: never });

export interface PreparedSession {
  argv: string[];
  /** Why these launch settings cannot be used. */
  launchProblem?: string;
  /** What the harness itself reads from the environment, on top of the step's own. */
  env: Record<string, string>;
  /** Known before launch only when Claude Code is given one or a session is resumed. Codex names its own. */
  id?: string;
  /** How the session is launched, e.g. `claude · opus · headless · sub-agents haiku`. */
  label: string;
  /** Takes no input and exits at the end of its turn (`claude -p`, `codex exec`). */
  oneShot: boolean;
}

export interface Problem {
  problem: string;
  /** Where to look, such as the session's log. */
  details?: string[];
  /** The command that clears the problem, when running the workflow again would only meet it again. */
  next?: string;
}

export interface SessionIo {
  cwd: string;
  env: Record<string, string>;
  /** A new file to keep the session's raw output in. */
  log(): string;
}

interface SessionResult {
  problem?: Problem;
  /** The id of a session the harness could only find once it ended. */
  id?: string;
}

/** What a supervised session's hook reports, named the same in both harnesses. */
export type HookKind =
  | "prompt"
  | "turn-end"
  | "permission"
  | "permission-prompt"
  | "tool-end"
  | "tool-batch"
  | "tell-prompt"
  | "tell-gap"
  | "tell-drop"
  | "tell-readiness"
  | "tell-start"
  | "tell-end";

type TellReadiness = "idle" | "working" | "permission" | "question" | "unknown" | "unavailable";

export interface Harness {
  prepare(request: SessionRequest): PreparedSession;
  /** Whether the session in `pane` has stopped the turn whose last activity was at `activityAt`, without a Stop hook. */
  turnInterrupted?(pane: string, activityAt: string): boolean;
  tellRuntime?: {
    open(launch: string, artifactRoot: string, folder: string): string | undefined;
    close(launch: string, directory: string, folder: string, replay?: (kind: string, payload: string) => void): void;
    replay(launch: string, directory: string, folder: string, report: (kind: string, payload: string) => void): void;
    observesTurn(
      target: Pick<TellTarget, "launch" | "directory" | "occurrence" | "session" | "pane">,
      turn: string,
    ): Promise<boolean>;
  };
  /** A manual run: the session from launch to exit. */
  run(session: PreparedSession, io: SessionIo): Promise<SessionResult>;
  readHook(
    kind: HookKind,
    payload: unknown,
    matchTell?: (session: string, message: string, promptId?: string) => string | undefined,
  ): HookObservation | undefined;
  readTellReadiness(
    pane: string,
    foregroundActivityAt?: string,
    target?: TellTarget,
  ): TellReadiness | Promise<TellReadiness>;
  submitTell(target: TellTarget, attempt: { ref: string; message: string }): TellReceipt | Promise<TellReceipt>;
  /** The busy top-level turn a hook fired in, when that hook can carry mid-turn tells into it. */
  turnHook(kind: HookKind, payload: unknown): TurnHook | undefined;
  /** What the hook prints to add `message` to its turn's context, or undefined when it could not carry it whole. */
  contextOutput(hook: TurnHook["hook"], message: string): string | undefined;
  /** The session a command runs inside, from the environment the harness gives its tool calls. */
  sessionId(env: Record<string, string | undefined>): string | undefined;
  /**
   * Starts a turn in the session with `message`, for a background command
   * that is about to exit. Returns why it could not, or null.
   */
  wake(session: string, message: string): string | null;
}

/** A session started in the foreground of the caller's terminal. */
export interface StartedSession {
  exited: Promise<number>;
  /** Ends the session and resolves once it has exited. */
  end(): Promise<void>;
}

const END_GRACE_MS = 5000;

/** Starts a session with the caller's terminal as its output, and as its input unless it is one-shot. */
export function startSession({ argv, oneShot }: PreparedSession, io: Omit<SessionIo, "log">): StartedSession {
  const stdin = oneShot ? "ignore" : "inherit";
  const child = Bun.spawn(argv, { cwd: io.cwd, env: io.env, stdio: [stdin, "inherit", "inherit"] });
  return {
    exited: child.exited,
    async end() {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), END_GRACE_MS);
      await child.exited;
      clearTimeout(killer);
    },
  };
}

/** Names the harness of a supervised session to the keylight commands it and its hooks run. */
export const HARNESS_VAR = "KEYLIGHT_HARNESS";

export function sessionLabel({
  launch,
  mode,
  resume,
  supervised,
}: Pick<SessionRequest, "launch" | "mode" | "resume" | "supervised">): string {
  const parts = [launch.harness, launch.model, launch.effort, supervised && mode === "headless" ? "autonomous" : mode];
  if (launch.harness === "claude" && (launch.subagents?.model || launch.subagents?.effort))
    parts.push(`sub-agents ${[launch.subagents?.model, launch.subagents?.effort].filter(Boolean).join(" · ")}`);
  if (resume) parts.push("resuming");
  return parts.filter(Boolean).join(" · ");
}

export function openingMessage(invocation: string, { parts }: Opening): string {
  return [invocation, ...parts].join("\n\n");
}

/** A one-shot session takes no input and exits at the end of its turn: a manual run's headless step. */
export const isOneShot = ({ mode, supervised }: SessionRequest) => mode === "headless" && !supervised;

/** What a supervised session's keylight commands read to know their harness. */
export const harnessEnv = ({ supervised, launch }: SessionRequest): Record<string, string> =>
  supervised ? { [HARNESS_VAR]: launch.harness } : {};
