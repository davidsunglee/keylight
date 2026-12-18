// Runs the reviewer for one round: checks the checkout and the reviewer's
// restrictions, decides which conversation it continues, and launches the
// harness. Headless, it runs a process per round with nothing to write to; in
// Rex, a pane below the caller that can write only its findings and is kept
// through remediation. Provider flags come from the shared harness; what the
// reviewer may do is decided here.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nativeCodexArgs } from "./codex-review-policy";
import type { Review, ReviewerLaunch, ReviewerMode, ReviewerSettings } from "./contracts";
import { FINDINGS_SCHEMA } from "./findings-format";
import {
  type Conversation,
  claudeConversationArgs,
  claudeHookSettings,
  claudeModelArgs,
  closePane,
  codexHookArgs,
  codexModelArgs,
  conversationId,
  HEADLESS,
  type HeadlessRun,
  openPane,
  PROGRAM_APP,
  paneRunning,
  processAlive,
  programStatus,
  REX_SESSION_VARS,
  startProcess,
  typeLine,
} from "./harness";
import {
  capturedFindings,
  capturesOf,
  codexHome,
  HOOK_TARGET_VAR,
  type HookTarget,
  localObservations,
  nativeHooks,
  nativeProgress,
  openCodexHome,
  openWritable,
  promptFileName,
  promptLine,
  REANSWER,
  type ReviewObservations,
  retireNativeReview,
  retireWritable,
  steeringWords,
  submissionInstructions,
  submissionReminder,
  writablePath,
} from "./native-review";
import { reviewPaths } from "./review-paths";

export type { Conversation };

type Env = Record<string, string | undefined>;

const SKILL = join(import.meta.dir, "..");

/** Built-in tools only: Bash for the read-only Git and file commands Claude Code approves itself. */
const CLAUDE_TOOLS = "Read,Glob,Grep,Agent,Bash";
/** A native reviewer also writes its findings, in its private directory alone. */
const CLAUDE_NATIVE_TOOLS = `${CLAUDE_TOOLS},Write`;
/**
 * Claude Code approves a Bash call only when every part of it reads plainly,
 * and it refuses `git -C`, so a reviewer that chains or redirects its reads
 * loses them. Allow rules cannot help: a rule for `git diff` would also permit
 * `git diff --output=<file>`, which writes.
 */
const CLAUDE_SHELL_RULE =
  "Read Git and files with one simple read-only command per Bash call, run from the checkout you start in: no `cd`, no `git -C`, and no chaining with `&&` or `;`. A call with any part that is not plainly read-only is refused whole. Give every sub-agent you start this rule.";

const CODEX_HOOK_TIMEOUT_S = 30;
/** How often a native reviewer's pane is asked about while its hooks report nothing new. */
const PANE_CHECK_MS = 2000;

/**
 * Where each platform keeps Claude Code's machine-level managed settings, which
 * still apply in restricted mode: the system folder, then macOS's managed
 * preferences.
 */
const CLAUDE_MANAGED: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/Library/Application Support/ClaudeCode", "/Library/Managed Preferences"],
  linux: ["/etc/claude-code"],
};

/**
 * Variables naming the session or pane the caller runs in, or its own effort
 * and sub-agent settings. A harness reads some of them as its own, and Claude
 * Code refuses to start inside a session it detects.
 */
const CALLER_VARS = new RegExp(
  [
    "^(KEYLIGHT|REX|CLAUDE_CODE_SUBAGENT|CLAUDE_CODE_MESSAGING|CLAUDE_CODE_CHILD|CLAUDE_CODE_SESSION)_",
    "^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_ENTRYPOINT|CLAUDE_CODE_SSE_PORT|CLAUDE_CODE_EXECPATH|CODEX_THREAD_ID)$",
  ].join("|"),
);

export type SessionOutcome = { conversation: string; findings: string } | { problem: string; conversation?: string };

/**
 * How long Rex must have shown a Claude Code turn a Stop continued as quiet,
 * with no newer report, before it counts as interrupted. Claude Code fires no
 * hook on the interrupt, and Rex shows the program idle within a moment of it,
 * but a quiet report near the Stop may be followed by working as the turn goes
 * on.
 */
const CONTINUED_QUIET_HOLD_MS = 5000;

/** Whether Rex has shown the program idle since `at`, as a turn that ended without a hook leaves it. */
function quietSince(status: ReturnType<typeof programStatus>, at: string | undefined) {
  const quiet = status?.state === "idle" || status?.state === "done";
  return quiet && !!at && Date.parse(status?.updated_at ?? "") > Date.parse(at);
}

/**
 * Whether the harness reports Rex its folder-trust dialog. Claude Code raises
 * it for a checkout it has not seen, before it takes the reviewer's first
 * prompt, so no hook reports while it shows.
 */
const atTrustDialog = (status: ReturnType<typeof programStatus>) =>
  status?.state === "blocked" && /\btrust\b/i.test(status.msg ?? "");

/** Whether Rex's last report is at least `ms` old, so nothing has changed since. */
const heldFor = (status: ReturnType<typeof programStatus>, ms: number) =>
  Date.now() - Date.parse(status?.updated_at ?? "") >= ms;

/** The person's tells claimed for a native reviewer's next prompt, and the line that gives it. */
export interface Steered {
  ref: string;
  line: string;
  words: string[];
}

export interface LaunchPlan {
  launchId: string;
  conversation?: Conversation;
  /** Told the harness process's id, and the conversation it works in when known, as soon as it starts. */
  started(pid: number, conversation?: string): void;
  signal?: AbortSignal;
}

function git(checkout: string, env: Env, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: checkout,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

/** The top of the Git checkout `cwd` is in, or undefined outside one. */
export function checkoutRoot(cwd: string, env: Env): string | undefined {
  const top = git(cwd, env, "rev-parse", "--show-toplevel");
  return top.code === 0 ? top.out : undefined;
}

/** The commit a new review is measured from: the prompt's `base`, otherwise the merge-base with main. */
export function resolveBase(checkout: string, prompt: string, env: Env): { commit: string } | { problem: string } {
  if (!existsSync(prompt)) return { problem: `The review prompt ${prompt} does not exist. Write it first.` };
  const front = /^---\n([\s\S]*?)\n---/.exec(readFileSync(prompt, "utf8"))?.[1] ?? "";
  const named = /^base:[ \t]*(\S+)/m.exec(front)?.[1];
  const base = named ?? git(checkout, env, "merge-base", "HEAD", "main").out;
  const commit = base && git(checkout, env, "rev-parse", "--verify", "--quiet", `${base}^{commit}`);
  if (commit && commit.code === 0) return { commit: commit.out };
  return {
    problem: named
      ? `The base ${named} in ${prompt} does not resolve in ${checkout}.`
      : `${prompt} names no base and ${checkout} has no merge-base with main. Add base to its front matter.`,
  };
}

/** How the reviewer runs for a caller in `pane`: in a pane of its own below the caller's in Rex, headless outside it. */
const reviewerMode = (pane: string | undefined): ReviewerMode => (pane ? "native" : "headless");

/** Why the reviewer settings cannot launch, before anything starts. */
export function reviewerChoiceProblem({ harness, model, effort }: ReviewerSettings): string | undefined {
  if (!Object.hasOwn(HEADLESS, harness)) return `The reviewer harness must be claude or codex, not ${harness}.`;
  if (model !== undefined && !/^[A-Za-z0-9][\w.:/@[\]-]*$/.test(model)) return `${model} is not a model name.`;
  const { efforts } = HEADLESS[harness];
  if (effort !== undefined && !efforts.includes(effort))
    return `${harness} takes effort ${efforts.join(", ")}, not ${effort}.`;
}

function recurrence(ledger: string): string {
  if (!existsSync(ledger)) return "";
  const rounds = new Map<string, Set<number>>();
  for (const line of readFileSync(ledger, "utf8").split("\n")) {
    try {
      const { id, round } = JSON.parse(line) as { id?: unknown; round?: unknown };
      if (typeof id === "string" && typeof round === "number") rounds.set(id, (rounds.get(id) ?? new Set()).add(round));
    } catch {}
  }
  const repeated = [...rounds].filter(([, seen]) => seen.size > 1);
  if (!repeated.length) return "";
  const listed = repeated.map(([id, seen]) => `${id} (rounds ${[...seen].sort((a, b) => a - b).join(", ")})`);
  return `Raised more than once, with the rounds each was raised in: ${listed.join("; ")}. Weigh a restated claim against how long it has stood.`;
}

/** How a reviewer harness reviews: the method it follows, and any rule for its shell. */
interface ReviewerGuide {
  method: string;
  shellRule?: string;
}

/** What the reviewer is told for the current round. */
function roundPrompt(review: Review, { method, shellRule }: ReviewerGuide): string {
  const { round, replacement } = review.current;
  const threshold = `Read and apply the finding threshold at ${join(SKILL, "FINDING-QUALITY.md")}.`;
  const frame =
    "Every finding names a line this change introduced or modified, or a review-prompt requirement it left unmet.";
  if (round === 1 || replacement) {
    const opening = [
      method,
      shellRule,
      threshold,
      `Base commit: ${review.base}`,
      `Review prompt: ${review.prompt}`,
      "Report every defect class through the output schema, naming every site where it occurs.",
      frame,
    ];
    if (replacement)
      opening.push(
        "",
        `You take over round ${round} from a reviewer whose conversation was lost. The invoking session's brief:`,
        replacement,
      );
    return opening.filter((line) => line !== undefined).join("\n");
  }
  const paths = reviewPaths(review);
  return [
    `The prior findings were remediated in: ${paths.round(round - 1).remediation}`,
    shellRule,
    threshold,
    "This is a convergence pass. Re-verify each prior finding against the current tree, and review the remediation commits for credible regressions they introduce. For every genuinely new finding, state the new evidence that makes its trigger credible.",
    recurrence(paths.ledger),
    "Report residuals and anything new through the output schema, reusing ids for findings that still stand. Report each defect class once, with every remaining site attached.",
    frame,
  ]
    .filter(Boolean)
    .join("\n");
}

function readIfPresent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The conversation an interrupted launch worked in: recorded at its start, or named in its log. */
function interruptedConversation(review: Review, launch: ReviewerLaunch): string | undefined {
  if (launch.conversation) return launch.conversation;
  const log = readIfPresent(reviewPaths(review).round(review.current.round).log(launch.launchId));
  return HEADLESS[review.reviewer.harness].read(log ?? "", "").conversation;
}

/** The conversation a launch reported, when it is the one the launch was given, or any for a new one its harness names. */
function launchedConversation(plan: LaunchPlan, run: HeadlessRun): string | undefined {
  const expected = plan.conversation && conversationId(plan.conversation);
  return !expected || run.conversation === expected ? run.conversation : undefined;
}

/** Why a finished launch produced no result for the round. */
function runProblem(plan: LaunchPlan, code: number, run: HeadlessRun, log: string): string | undefined {
  if (plan.signal?.aborted) return "The review was interrupted.";
  if (code !== 0) return `The reviewer exited with status ${code}.${tail(readFileSync(log, "utf8"))}`;
  if (run.problem || !run.result) return run.problem ?? "The reviewer returned no findings.";
  if (!launchedConversation(plan, run))
    return `The reviewer reported conversation ${run.conversation ?? "none"}, not ${plan.conversation ? conversationId(plan.conversation) : "a new one"}.`;
}

/** The last lines a failed process wrote that are not events, such as a launcher's refusal. */
function tail(log: string): string {
  const lines = log.split("\n").filter((line) => line.trim() && !line.startsWith("{"));
  return lines.length ? `\n${lines.slice(-3).join("\n")}` : "";
}

/**
 * The command a round's reviewer runs: Codex through reviewer.sh, which
 * verifies its policy and adds its sandbox, and Claude Code in restricted print
 * mode with its own tools only. Exported for `bun run check:harness`.
 * @public
 */
export function reviewerCommand(
  checkout: string,
  review: Pick<Review, "reviewer" | "prompt">,
  turn: { prompt: string; conversation?: Conversation; output: string; reviewSkill: string },
): string[] {
  const { reviewSkill, ...headless } = turn;
  const args = HEADLESS[review.reviewer.harness].args({
    ...headless,
    choice: review.reviewer,
    schema: FINDINGS_SCHEMA,
  });
  if (review.reviewer.harness === "codex") return ["sh", join(import.meta.dir, "reviewer.sh"), checkout, ...args];
  return [
    ...HEADLESS.claude.program,
    ...args,
    "--restricted",
    "--strict-mcp-config",
    "--tools",
    CLAUDE_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    // Read access for the finding threshold, the code-review skill, and the prompt and the documents it names.
    "--add-dir",
    SKILL,
    "--add-dir",
    reviewSkill,
    "--add-dir",
    dirname(dirname(review.prompt)),
  ];
}

/**
 * A native Claude Code reviewer: restricted, its own tools only, writing in
 * its private directory alone. Exported for `bun run check:harness`.
 * @public
 */
export function nativeClaudeCommand(
  review: Review,
  target: HookTarget,
  conversation: Conversation | undefined,
  line: string,
  reviewSkill: string,
): { argv: string[] } {
  const settings = {
    // A folder granted through settings raises no trust prompt; Write permits nothing, so the grant is an Edit rule.
    permissions: {
      allow: [`Edit(/${target.writable}/**)`],
      additionalDirectories: [target.writable, SKILL, reviewSkill, dirname(dirname(review.prompt))],
    },
    hooks: claudeHookSettings(nativeHooks("claude")),
  };
  return {
    argv: [
      "claude",
      line,
      ...(conversation ? claudeConversationArgs(conversation) : []),
      ...claudeModelArgs(review.reviewer),
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      CLAUDE_NATIVE_TOOLS,
      "--permission-mode",
      "dontAsk",
      "--settings",
      JSON.stringify(settings),
    ],
  };
}

/** A native Codex reviewer in its review's own Codex home, its policy verified by Codex before each start or resume. */
async function nativeCodexCommand(
  checkout: string,
  review: Review,
  target: HookTarget,
  env: Env,
  conversation: Conversation | undefined,
  line: string,
): Promise<{ argv: string[] } | { problem: string }> {
  const hooks = codexHookArgs(nativeHooks("codex"), CODEX_HOOK_TIMEOUT_S);
  const policy = await nativeCodexArgs({
    checkout,
    home: env.CODEX_HOME!,
    env,
    writable: target.writable,
    launchId: target.launchId,
    hooks,
  });
  if ("problem" in policy) return policy;
  return { argv: nativeCodexArgv(checkout, review, policy.args, conversation, line) };
}

/**
 * A native Codex reviewer's command, given its verified policy arguments.
 * Exported for `bun run check:harness`.
 * @public
 */
export function nativeCodexArgv(
  checkout: string,
  review: Pick<Review, "reviewer">,
  policyArgs: string[],
  conversation: Conversation | undefined,
  line: string,
): string[] {
  const resume = conversation && "resume" in conversation ? conversation.resume : undefined;
  return [
    "codex",
    ...(resume ? ["resume"] : []),
    ...codexModelArgs(review.reviewer),
    ...policyArgs,
    // The hooks are the launch's own, given as flags, which no one else could have changed.
    "--dangerously-bypass-hook-trust",
    "-C",
    checkout,
    ...(resume ? [resume] : []),
    line,
  ];
}

/** Where a native reviewer opens and keeps its observations. */
export interface NativeHost {
  /** The caller's pane, below which a native reviewer opens; none outside Rex. */
  pane?: string;
  observations?: ReviewObservations;
}

/** A round's reviewer for the native harness: started or told the round, then followed through its hooks. */
export type NativeFollow =
  | { findings: string; conversation: string }
  /** `askingTrust` names the checkout the pane asks the person to trust before the reviewer starts. */
  | { waiting: string; conversation?: string; missed?: number; askingTrust?: string }
  | { gone: string; conversation?: string };

export function reviewerSession(checkout: string, env: Env, host: NativeHost = {}) {
  const reviewerEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !CALLER_VARS.test(name)));
  const mode = reviewerMode(host.pane);
  const observations = host.observations ?? localObservations;
  const paneChecks = new Map<string, { at: number; running: boolean | { problem: string } }>();
  const statusChecks = new Map<string, { at: number; status: ReturnType<typeof programStatus> }>();

  /** Restricted mode loads no user skills, so a Claude reviewer reads the code-review skill from its folder. */
  const claudeReviewSkill = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills", "code-review");

  function reviewerGuide(harness: ReviewerSettings["harness"]): ReviewerGuide {
    if (harness === "codex") return { method: "Run the code-review skill." };
    return {
      method: `Read ${join(claudeReviewSkill, "SKILL.md")} and follow it as the code-review skill.`,
      shellRule: CLAUDE_SHELL_RULE,
    };
  }

  function reviewerProblem(harness: ReviewerSettings["harness"]): string | undefined {
    if (!Bun.which(harness, { PATH: env.PATH ?? "" })) return `\`${harness}\` is not on PATH.`;
    if (harness === "codex") return; // reviewer.sh verifies Codex's effective policy at every launch.
    const managed = CLAUDE_MANAGED[process.platform];
    if (!managed)
      return "Cannot verify Claude Code's managed settings on this platform. Use a macOS or Linux reviewer host.";
    const check = Bun.spawnSync(["sh", join(import.meta.dir, "check-managed-settings.sh"), ...managed], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    if (check.exitCode !== 0) return check.stderr.toString().trim();
    if (!existsSync(join(claudeReviewSkill, "SKILL.md")))
      return `A Claude reviewer needs the code-review skill in ${claudeReviewSkill}. Install it there, or use a Codex reviewer.`;
  }

  function gitProblem(base: string): string | undefined {
    if (git(checkout, env, "rev-parse", "--verify", "--quiet", `${base}^{commit}`).code !== 0)
      return `The base ${base} does not resolve in ${checkout}.`;
    const diff = git(checkout, env, "diff", "--quiet", `${base}...HEAD`);
    if (diff.code === 0) return `Nothing is committed in ${checkout} since the base ${base}.`;
    if (diff.code !== 1) return `Git could not compare ${checkout} with ${base}: ${diff.err}`;
    const status = git(checkout, env, "status", "--porcelain", "--untracked-files=normal");
    if (status.code !== 0) return `Git could not read the status of ${checkout}: ${status.err}`;
    if (status.out) return `${checkout} has uncommitted changes. Commit or remove them before the round.`;
  }

  function outcome(review: Review, plan: LaunchPlan, code: number, run: HeadlessRun, log: string): SessionOutcome {
    const problem = runProblem(plan, code, run, log);
    if (!problem) return { conversation: run.conversation!, findings: run.result! };
    const owned = launchedConversation(plan, run);
    const kept = owned && HEADLESS[review.reviewer.harness].conversationExists(owned, env);
    return { problem: `${problem}\nLog: ${log}`, ...(kept && { conversation: owned }) };
  }

  /** Whether the pane runs, asked of Rex at most every PANE_CHECK_MS. */
  function paneState(pane: string) {
    const known = paneChecks.get(pane);
    if (known && Date.now() - known.at < PANE_CHECK_MS) return known.running;
    const running = paneRunning(pane);
    paneChecks.set(pane, { at: Date.now(), running });
    return running;
  }

  /** What the reviewer's harness last told Rex about its program, asked at most every PANE_CHECK_MS. */
  function reportedStatus(pane: string, app: string) {
    const known = statusChecks.get(pane);
    if (known && Date.now() - known.at < PANE_CHECK_MS) return known.status;
    const status = programStatus(pane, app);
    statusChecks.set(pane, { at: Date.now(), status });
    return status;
  }

  /** Where the harness keeps the review's conversations: a native Codex reviewer's are in its review's own home. */
  const conversationEnv = (review: Review) =>
    mode === "native" && review.reviewer.harness === "codex" ? { ...env, CODEX_HOME: codexHome(review, env) } : env;

  const codexEnv = (review: Review) =>
    review.reviewer.harness === "codex"
      ? { ...reviewerEnv, CODEX_HOME: openCodexHome(review, checkout, env) }
      : reviewerEnv;

  /** The command a native reviewer's pane runs, with the hooks that report its own agent's writes and turns. */
  async function nativeCommand(
    review: Review,
    target: HookTarget,
    conversation: Conversation | undefined,
    line: string,
  ): Promise<{ argv: string[] } | { problem: string }> {
    const sessionEnv = codexEnv(review);
    const argv =
      review.reviewer.harness === "claude"
        ? nativeClaudeCommand(review, target, conversation, line, claudeReviewSkill)
        : await nativeCodexCommand(checkout, review, target, sessionEnv, conversation, line);
    if ("problem" in argv) return argv;
    const passed = {
      PATH: sessionEnv.PATH,
      CLAUDE_CONFIG_DIR: sessionEnv.CLAUDE_CONFIG_DIR,
      CODEX_HOME: review.reviewer.harness === "codex" ? sessionEnv.CODEX_HOME : undefined,
      [HOOK_TARGET_VAR]: JSON.stringify(target),
    };
    const assignments = Object.entries(passed).flatMap(([name, value]) => (value ? [`${name}=${value}`] : []));
    // A Rex pane starts from the login environment, which names the pane itself, and may name the caller's session.
    const unset = [...REX_SESSION_VARS, ...Object.keys(env).filter((name) => CALLER_VARS.test(name))];
    return { argv: ["env", ...[...new Set(unset)].flatMap((name) => ["-u", name]), ...assignments, ...argv.argv] };
  }

  /** The prompt file of the round's current request, which the reviewer reads. */
  const promptFile = (review: Review) =>
    join(reviewPaths(review).round(review.current.round).dir, promptFileName(review.current.requestId));

  /** Writes the current request's instructions where the reviewer can read them, and returns the line that points it there. */
  function writePrompt(review: Review, parts: string[], writable: string, steered?: Steered): string {
    const file = promptFile(review);
    mkdirSync(dirname(file), { recursive: true });
    const instructions = submissionInstructions(writable, review.current.requestId, FINDINGS_SCHEMA);
    writeFileSync(file, `${[...parts, instructions].join("\n\n")}\n`);
    return steered?.line ?? promptLine(file, review);
  }

  /** The round's own instructions, with the person's words after them. */
  function roundParts(review: Review, steered?: Steered) {
    const opening = roundPrompt(review, reviewerGuide(review.reviewer.harness));
    return steered ? [opening, steeringWords(steered.ref, steered.words, false)] : [opening];
  }

  /**
   * Whether the reviewer's own agent is idle in its pane: its last turn ended
   * with nothing running, or was interrupted. Claude Code reports no
   * interrupt, so a turn Rex shows idle since its last report is recorded as
   * one.
   */
  function idle(review: Review, launch: ReviewerLaunch): boolean {
    const last = lastTurnEvent(review, launch);
    if (!last) return false;
    const status = launch.pane ? reportedStatus(launch.pane, PROGRAM_APP[review.reviewer.harness]) : undefined;
    if (status?.state === "blocked") return false;
    if (last.event === "interrupt" || (last.event === "turn-end" && last.background === 0)) return true;
    if (!quietSince(status, last.at)) return false;
    if (last.event === "tell-continue" && !heldFor(status, CONTINUED_QUIET_HOLD_MS)) return false;
    const { session, turn } = last;
    observations.record(review, { launch: launch.launchId, session, turn, event: "interrupt" });
    return true;
  }

  /**
   * The launch's last observation that says where its conversation's turn
   * stands. After a Stop that continued the turn, that is the turn's own
   * later work. Until there is some, a Claude Code turn is measured from the
   * Stop, which `idle` holds to CONTINUED_QUIET_HOLD_MS; a Codex turn waits
   * for its later work, since Codex reports its own interrupt.
   */
  function lastTurnEvent(review: Review, launch: ReviewerLaunch) {
    const session = launch.conversation ?? review.conversation;
    const ours = observations
      .read(review)
      .filter((each) => each.launch === launch.launchId && each.session === session);
    const at = ours.findLastIndex((each) => each.event !== "submission" && each.event !== "acknowledgement");
    const last = ours[at];
    if (last?.event !== "tell-continue") return last;
    const later = ours.slice(at + 1).findLast((each) => each.turn === last.turn);
    return later ?? (review.reviewer.harness === "claude" ? last : undefined);
  }

  return {
    mode,
    idle,

    /** The line a prompt for the round's current request is given by, naming the tell attempt it carries. */
    promptLine: (review: Review, ref?: string) => promptLine(promptFile(review), review, ref),

    /**
     * Tells a reviewer kept open in its pane, idle, that its round's request
     * was revised: the person's words when they wait for it, or only to answer
     * the round again.
     */
    tell(review: Review, launch: ReviewerLaunch, steered?: Steered): string | undefined {
      const writable = writablePath(launch.launchId).find(existsSync);
      if (!writable || !launch.pane) return "its private directory or pane is gone";
      const parts = steered ? [steeringWords(steered.ref, steered.words, true)] : [REANSWER];
      return typeLine(launch.pane, writePrompt(review, parts, writable, steered));
    },

    /** Reminds a reviewer kept open in its pane, idle, to write its findings for the round's current request with its file-writing tool. */
    remind(review: Review, launch: ReviewerLaunch): string | undefined {
      const writable = writablePath(launch.launchId).find(existsSync);
      if (!writable || !launch.pane) return "its private directory or pane is gone";
      return typeLine(launch.pane, submissionReminder(writable, review.current.requestId));
    },

    /** Why the round cannot run now: a base, diff or checkout Git cannot vouch for, restrictions it cannot verify, or a missing review method. */
    preflight: (review: Review) => gitProblem(review.base) ?? reviewerProblem(review.reviewer.harness),

    /** Whether a recorded launch is still working, has ended, or has a harness process nobody follows. */
    launchState(launch: ReviewerLaunch): "running" | "gone" | "unknown" {
      if (processAlive(launch.owner)) return "running";
      return launch.process && processAlive(launch.process) ? "unknown" : "gone";
    },

    /**
     * The conversation the next launch continues or starts. A recorded
     * conversation the harness no longer has is lost; an interrupted launch's
     * conversation is picked up when the harness kept it.
     */
    plan(review: Review, previous?: ReviewerLaunch): { conversation?: Conversation } | { problem: string; lost: true } {
      const provider = HEADLESS[review.reviewer.harness];
      if (review.conversation) {
        if (provider.conversationExists(review.conversation, conversationEnv(review)))
          return { conversation: { resume: review.conversation } };
        return { problem: `The ${review.reviewer.harness} conversation ${review.conversation} is gone.`, lost: true };
      }
      const interrupted = previous && interruptedConversation(review, previous);
      if (interrupted && provider.conversationExists(interrupted, conversationEnv(review)))
        return { conversation: { resume: interrupted } };
      return provider.namesConversation ? { conversation: { start: crypto.randomUUID() } } : {};
    },

    /**
     * The review's pane, when its reviewer is still open there to take the
     * next round. A pane that already took the current round failed it, and
     * its launch's log still holds that attempt's submission for the same
     * request, so the retry needs a new launch.
     */
    reusablePane(review: Review): { launchId: string; pane: string } | { problem: string } | undefined {
      const kept = review.pane;
      if (!kept || kept.round === review.current.round) return undefined;
      if (!review.conversation || !writablePath(kept.launchId).some(existsSync)) return undefined;
      const running = paneState(kept.pane);
      if (typeof running === "object")
        return { problem: `Rex cannot say whether the reviewer's pane ${kept.pane} runs: ${running.problem}` };
      return running ? kept : undefined;
    },

    /**
     * Opens the round's native reviewer in a pane below the caller's, or
     * tells the one kept open in `reuse` about the round. Returns without
     * waiting; `follow` sees the round through.
     */
    async start(
      review: Review,
      launch: { launchId: string; conversation?: Conversation; reuse?: string; steered?: Steered },
    ): Promise<{ pane: string; conversation?: string } | { problem: string }> {
      const { launchId, reuse, steered } = launch;
      const parts = roundParts(review, steered);
      if (reuse) {
        const writable = writablePath(launchId).find(existsSync)!;
        const problem = typeLine(reuse, writePrompt(review, parts, writable, steered));
        if (problem) return { problem: `The reviewer in pane ${reuse} could not be told about the round: ${problem}` };
        return { pane: reuse, conversation: review.conversation };
      }
      const writable = openWritable(launchId, [checkout, dirname(dirname(review.prompt))]);
      if (!writable)
        return {
          problem: "No folder outside the checkout and the review could hold the reviewer's private directory.",
        };
      const target: HookTarget = {
        harness: review.reviewer.harness,
        launchId,
        writable,
        captures: capturesOf(review, launchId),
        destination: observations.destination(review),
      };
      const command = await nativeCommand(
        review,
        target,
        launch.conversation,
        writePrompt(review, parts, writable, steered),
      );
      const opened =
        "problem" in command
          ? command
          : openPane(host.pane!, {
              side: "below",
              cwd: checkout,
              label: `review ${review.reviewNumber} · ${review.boundary}`,
              focus: false,
              command: command.argv,
            });
      if ("problem" in opened) {
        retireWritable(launchId);
        return {
          problem: "argv" in command ? `Rex could not open the reviewer's pane: ${opened.problem}` : opened.problem,
        };
      }
      return { pane: opened.pane, ...(launch.conversation && { conversation: conversationId(launch.conversation) }) };
    },

    /**
     * Where the native reviewer's work on the round stands, from what its
     * hooks reported and whether its pane runs. Before its first hook, a pane
     * Rex shows at the harness's folder-trust dialog is asking to trust the
     * checkout.
     */
    follow(review: Review, launch: ReviewerLaunch): NativeFollow {
      const { launchId, pane } = launch;
      const request = review.current.requestId;
      const observed = observations.read(review);
      const progress = nativeProgress(observed, {
        launchId,
        request,
        conversation: launch.conversation,
      });
      if ("submitted" in progress) {
        const findings = capturedFindings(review, launchId, progress.submitted.sha256);
        if (findings) return { findings, conversation: progress.conversation };
        return {
          gone: `The findings the reviewer submitted for round ${review.current.round} are no longer where they were kept.`,
          conversation: progress.conversation,
        };
      }
      const running = paneState(pane!);
      if (running === false)
        return {
          gone: `The reviewer's pane closed before it submitted findings for round ${review.current.round}. Retry the round to resume its conversation.`,
          ...(progress.conversation && { conversation: progress.conversation }),
        };
      if (running !== true)
        return { waiting: `Rex cannot say whether the reviewer's pane ${pane} runs: ${running.problem}` };
      const heard = observed.some((observation) => observation.launch === launchId);
      if (!heard && atTrustDialog(reportedStatus(pane!, PROGRAM_APP[review.reviewer.harness])))
        return { ...progress, askingTrust: checkout };
      return progress;
    },

    /**
     * Closes the reviewer's pane and retires its launch; a clean review also
     * takes its Codex home and captures. A pane Rex could not close keeps
     * them all, and the problem is returned.
     */
    close(review: Review, launchId: string, pane: string | undefined, clean: boolean): string | undefined {
      if (pane) {
        const problem = closePane(pane);
        if (problem) return `Rex could not close the reviewer's pane ${pane}: ${problem}`;
        paneChecks.delete(pane);
      }
      retireWritable(launchId);
      if (clean) retireNativeReview(review, env);
    },

    async run(review: Review, plan: LaunchPlan): Promise<SessionOutcome> {
      const provider = HEADLESS[review.reviewer.harness];
      const round = reviewPaths(review).round(review.current.round);
      mkdirSync(round.dir, { recursive: true });
      const log = round.log(plan.launchId);
      const output = round.output(review.current.requestId);
      const argv = reviewerCommand(checkout, review, {
        prompt: roundPrompt(review, reviewerGuide(review.reviewer.harness)),
        reviewSkill: claudeReviewSkill,
        conversation: plan.conversation,
        output,
      });
      const fd = openSync(log, "a");
      let child: ReturnType<typeof startProcess>;
      try {
        child = startProcess(argv, {
          cwd: checkout,
          env: reviewerEnv,
          stdin: "ignore",
          stdout: fd,
          stderr: fd,
        });
      } finally {
        closeSync(fd);
      }
      plan.started(child.pid, plan.conversation && conversationId(plan.conversation));
      plan.signal?.addEventListener("abort", () => void child.end(), { once: true });
      const code = await child.exited;
      return outcome(review, plan, code, provider.read(readFileSync(log, "utf8"), readIfPresent(output)), log);
    },
  };
}

export type ReviewerSession = ReturnType<typeof reviewerSession>;
