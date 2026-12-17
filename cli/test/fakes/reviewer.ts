// Stands in for `claude` and `codex` as reviewers when a review test puts a
// directory of wrappers first on PATH. Each review launch is recorded, then
// answers as the test's plan says for its program: headless as one process,
// or native, launched with a hook target, as fakes/native-reviewer.ts does.
//
//   $FAKE_REVIEWER_DIR/launches.jsonl    one ReviewerLaunch per line, appended
//   $FAKE_REVIEWER_DIR/plan.json         { claude?: ReviewAct[], codex?: ReviewAct[], startup?: string, ... }
//   $FAKE_REVIEWER_DIR/cues/<name>       written by the test to let a waiting reviewer answer
//
// Codex's startup report and configuration requests are answered as the
// launcher's preflight expects: the startup report from `startup` when the
// plan gives one, and the configuration with the plan's MCP servers and hooks
// enabled unless the launch's overrides turn them off. Each
// conversation is filed where the real harness keeps it, under CODEX_HOME or
// CLAUDE_CONFIG_DIR, and resuming one that is not there fails as the real
// harness does.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { answer, conversationFile, type ReviewAct } from "./review-answers";

export type { ReviewAct };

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
  ? (JSON.parse(readFileSync(planFile, "utf8")) as {
      startup?: string;
      inheritedHooks?: string[];
      mcpServers?: string[];
      stubbornServers?: boolean;
    } & Record<string, ReviewAct[]>)
  : {};

/** The value each `-c key=value` override in the arguments sets, by key, as written. */
function overrides(args: string[]): Map<string, string> {
  const set = new Map<string, string>();
  for (const [i, arg] of args.entries())
    if (arg === "-c") {
      const [key = "", ...value] = (args[i + 1] ?? "").split("=");
      set.set(key, value.join("="));
    }
  return set;
}

/** The hooks the overrides give the session, as Codex lists them. */
function sessionHooks(set: Map<string, string>) {
  return [...set.keys()]
    .filter((key) => key.startsWith("hooks.") && key !== "hooks.state")
    .map((key) => ({ key: `/<session-flags>/config.toml:${key.slice(6)}:0:0`, source: "sessionFlags", enabled: true }));
}

async function answerConfig() {
  const set = overrides(argv);
  const unquote = (value: string | undefined) => value?.replace(/^"|"$/g, "");
  const disabled = set.get("hooks.state") ?? "";
  const inherited = (plan.inheritedHooks ?? []).map((key) => ({
    key,
    source: "project",
    enabled: !disabled.includes(JSON.stringify(key)),
  }));
  const turnedOff = (name: string) =>
    argv.some(
      (arg) =>
        arg.includes(`${JSON.stringify(name)}={enabled=false}`) ||
        (arg.startsWith(`mcp_servers.${JSON.stringify(name)}=`) && arg.includes("enabled=false")),
    );
  const servers = Object.fromEntries(
    (plan.mcpServers ?? []).map((name) => [name, { enabled: plan.stubbornServers ? true : !turnedOff(name) }]),
  );
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    const reply = (result: unknown) => console.log(JSON.stringify({ id: request.id, result }));
    if (request.method === "initialize") reply({});
    if (request.method === "config/read")
      reply({
        config: {
          mcp_servers: servers,
          approval_policy: unquote(set.get("approval_policy")),
          default_permissions: unquote(set.get("default_permissions")),
          notify: set.get("notify") === "[]" ? [] : ["sh"],
        },
      });
    if (request.method === "hooks/list") reply({ data: [{ hooks: [...sessionHooks(set), ...inherited] }] });
  }
}

const valueAfter = (flag: string) => {
  const at = argv.indexOf(flag);
  return at === -1 ? undefined : argv[at + 1];
};

async function awaitCue(name: string | undefined) {
  while (name && !existsSync(join(dir, "cues", name))) await Bun.sleep(20);
}

function fileConversation(id: string, act: ReviewAct) {
  if (act.forget) return;
  const file = conversationFile(program, id);
  mkdirSync(join(file, ".."), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ prompt: argv.at(program === "codex" ? -1 : 1) })}\n`);
}

if (program === "codex" && argv[0] === "queue") {
  const thread = valueAfter("--thread");
  appendFileSync(join(process.env.CODEX_HOME as string, `queue-${thread}`), `${valueAfter("--message")}\n`);
  process.exit(0);
}

if (process.env.KEYLIGHT_REVIEWER_HOOK) {
  const { runNative } = await import("./native-reviewer");
  await runNative(program, argv, dir);
  process.exit(0);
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
if (isResume && !existsSync(conversationFile(program, resumed as string))) {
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
