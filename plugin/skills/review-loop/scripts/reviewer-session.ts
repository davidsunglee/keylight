// Runs the reviewer for one round: checks the checkout and the reviewer's
// restrictions, decides which conversation it continues, and launches the
// harness with nothing to write to. Provider flags come from the shared
// harness; what the reviewer may do is decided here.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Review, ReviewerLaunch, ReviewerSettings } from "./contracts";
import { FINDINGS_SCHEMA } from "./findings-format";
import { type Conversation, conversationId, HEADLESS, type HeadlessRun, processAlive, startProcess } from "./harness";
import { reviewPaths } from "./review-paths";

type Env = Record<string, string | undefined>;

const SKILL = join(import.meta.dir, "..");

/** Built-in tools only: Bash for the read-only Git and file commands Claude Code approves itself. */
const CLAUDE_TOOLS = "Read,Glob,Grep,Agent,Bash";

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

/** How the reviewer runs where this command runs. */
export function reviewerMode(env: Env): "headless" | { problem: string } {
  if (env.REX_BLOCK)
    return {
      problem:
        "A review inside Rex runs its reviewer in a pane of its own, which this version cannot open yet. Run the review outside Rex.",
    };
  return "headless";
}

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

/** What the reviewer is told for the current round. */
function roundPrompt(review: Review, method: string): string {
  const { round, replacement } = review.current;
  const threshold = `Read and apply the finding threshold at ${join(SKILL, "FINDING-QUALITY.md")}.`;
  const frame =
    "Every finding names a line this change introduced or modified, or a review-prompt requirement it left unmet.";
  if (round === 1 || replacement) {
    const opening = [
      method,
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
    return opening.join("\n");
  }
  const paths = reviewPaths(review);
  return [
    `The prior findings were remediated in: ${paths.round(round - 1).remediation}`,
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

export function reviewerSession(checkout: string, env: Env) {
  const reviewerEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !CALLER_VARS.test(name)));

  /** Restricted mode loads no user skills, so a Claude reviewer reads the code-review skill from its folder. */
  const claudeReviewSkill = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills", "code-review");

  function reviewMethod(harness: ReviewerSettings["harness"]): string {
    return harness === "claude"
      ? `Read ${join(claudeReviewSkill, "SKILL.md")} and follow it as the code-review skill.`
      : "Run the code-review skill.";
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
    const status = git(checkout, env, "status", "--porcelain");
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

  return {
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
        if (provider.conversationExists(review.conversation, env))
          return { conversation: { resume: review.conversation } };
        return { problem: `The ${review.reviewer.harness} conversation ${review.conversation} is gone.`, lost: true };
      }
      const interrupted = previous && interruptedConversation(review, previous);
      if (interrupted && provider.conversationExists(interrupted, env))
        return { conversation: { resume: interrupted } };
      return provider.namesConversation ? { conversation: { start: crypto.randomUUID() } } : {};
    },

    async run(review: Review, plan: LaunchPlan): Promise<SessionOutcome> {
      const provider = HEADLESS[review.reviewer.harness];
      const round = reviewPaths(review).round(review.current.round);
      mkdirSync(round.dir, { recursive: true });
      const log = round.log(plan.launchId);
      const output = round.output(review.current.requestId);
      const argv = reviewerCommand(checkout, review, {
        prompt: roundPrompt(review, reviewMethod(review.reviewer.harness)),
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
