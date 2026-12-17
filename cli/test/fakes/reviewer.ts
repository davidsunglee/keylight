// Stands in for `claude` and `codex` as headless reviewers when a review test
// puts a directory of wrappers first on PATH. Each review launch is recorded,
// then answers as the test's plan says for its program.
//
//   $FAKE_REVIEWER_DIR/launches.jsonl    one ReviewerLaunch per line, appended
//   $FAKE_REVIEWER_DIR/plan.json         { claude?: ReviewAct[], codex?: ReviewAct[], startup?: string }
//   $FAKE_REVIEWER_DIR/cues/<name>       written by the test to let a waiting reviewer answer
//
// Codex's startup report and configuration requests are answered as the
// launcher's preflight expects, from `startup` when the plan gives one. Each
// conversation is filed where the real harness keeps it, under CODEX_HOME or
// CLAUDE_CONFIG_DIR, and resuming one that is not there fails as the real
// harness does.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface ReviewAct {
  /** Answers with one should-fix finding, or none. */
  verdict?: "clean" | "findings";
  /** Answers with exactly these bytes instead. */
  findings?: string;
  exit?: number;
  stderr?: string;
  /** Answers only once the test writes cues/<name>. */
  awaitCue?: string;
  /** Files no conversation, as a harness that lost it. */
  forget?: boolean;
  /** Reports this conversation instead of the one launched or resumed. */
  conversation?: string;
}

export interface ReviewerLaunch {
  program: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

const NO_REQUIREMENTS = '{"appServerVersion":"0.178.0","configRequirements":{"requirements":null}}';

const [program = "", ...argv] = process.argv.slice(2);
const dir = process.env.FAKE_REVIEWER_DIR as string;
mkdirSync(dir, { recursive: true });
const planFile = join(dir, "plan.json");
const plan = existsSync(planFile)
  ? (JSON.parse(readFileSync(planFile, "utf8")) as { startup?: string } & Record<string, ReviewAct[]>)
  : {};

async function answerConfig() {
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
    if (request.id === 2) console.log(JSON.stringify({ id: 2, result: { config: { mcp_servers: {} } } }));
  }
}

const valueAfter = (flag: string) => {
  const at = argv.indexOf(flag);
  return at === -1 ? undefined : argv[at + 1];
};

function answer(act: ReviewAct): string {
  if (act.findings !== undefined) return act.findings;
  const finding = {
    id: "S1",
    severity: "should-fix",
    file: "sample.txt",
    line: 1,
    sibling_sites: [],
    finding: "The bound is one short of the requirement.",
    requires_design_decision: false,
  };
  const findings = act.verdict === "clean" ? [] : [finding];
  return JSON.stringify({
    verdict: act.verdict ?? "findings",
    summary: `Standards: ${findings.length}. Spec: 0.`,
    standards: findings,
    spec: [],
  });
}

async function awaitCue(name: string | undefined) {
  while (name && !existsSync(join(dir, "cues", name))) await Bun.sleep(20);
}

function conversationFile(id: string) {
  return program === "codex"
    ? join(process.env.CODEX_HOME as string, "sessions", "2026", "12", "16", `rollout-2026-12-16T00-00-00-${id}.jsonl`)
    : join(process.env.CLAUDE_CONFIG_DIR as string, "projects", "-fake", `${id}.jsonl`);
}

function fileConversation(id: string, act: ReviewAct) {
  if (act.forget) return;
  const file = conversationFile(id);
  mkdirSync(join(file, ".."), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ prompt: argv.at(program === "codex" ? -1 : 1) })}\n`);
}

if (program === "codex" && argv[0] === "app-server") {
  if (argv[1] === "--print-startup-config") console.log(plan.startup ?? NO_REQUIREMENTS);
  else await answerConfig();
  process.exit(0);
}

const kept = Object.entries(process.env).filter(([key]) => /^(KEYLIGHT_|REX_|CLAUDE|CODEX_THREAD)/.test(key));
const launch: ReviewerLaunch = { program, argv, cwd: process.cwd(), env: Object.fromEntries(kept) as never };
appendFileSync(join(dir, "launches.jsonl"), `${JSON.stringify(launch)}\n`);
const act = plan[program]?.shift() ?? {};
writeFileSync(planFile, JSON.stringify(plan));

const resumed = program === "codex" ? argv[argv.indexOf("resume") + 1] : valueAfter("--resume");
const isResume = program === "codex" ? argv.includes("resume") : resumed !== undefined;
if (isResume && !existsSync(conversationFile(resumed as string))) {
  console.error(`No conversation found with id ${resumed}`);
  process.exit(1);
}
const conversation = act.conversation ?? (isResume ? resumed : valueAfter("--session-id")) ?? crypto.randomUUID();
if (program === "codex") console.log(JSON.stringify({ type: "thread.started", thread_id: conversation }));
await awaitCue(act.awaitCue);
fileConversation(conversation as string, act);
if (act.stderr) console.error(act.stderr);
if (program === "codex") {
  writeFileSync(valueAfter("-o") as string, answer(act));
  console.log(JSON.stringify({ type: "turn.completed" }));
} else {
  const output = JSON.parse(answer(act));
  console.log(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: conversation,
      structured_output: output,
    }),
  );
}
process.exit(act.exit ?? 0);
