// The Claude Code and Codex harnesses: the session commands each builds, and
// `check:harness`, which holds those commands against each CLI's help, run
// here against fake CLIs whose help a test writes.

import { describe, expect, test } from "bun:test";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { closeClaudeTellDirectory, openClaudeTellDirectory } from "../claude-tell";
import {
  HARNESSES,
  LINEAR_TOOLS,
  linearCommand,
  namingCommand,
  type SessionRequest,
  startSession,
  stepHarness,
} from "../harness";
import { replayHook } from "../hooks";
import type { LaunchSettings, Step } from "../settings";
import { eventReader, eventually, fakeHarness, scopedEnv, tempDir } from "./support";

const CHECK = join(import.meta.dir, "check-harness.ts");

/** The settings Claude Code is given for a session in the task folder "/s". */
const claudeSettings = (hooks?: object) =>
  JSON.stringify({
    permissions: { additionalDirectories: ["/s"], deny: ["AskUserQuestion"] },
    ...(hooks && { hooks }),
  });
/** The override that removes Codex's structured-question tools from every session keylight starts. */
const NO_QUESTIONS = ["-c", "tools.experimental_request_user_input.enabled=false"];

function request(launch: LaunchSettings, mode: Step["mode"], resume?: SessionRequest["resume"]): SessionRequest {
  const target = { step: "tdd", task: "demo", folder: "/s", mode, launch };
  return resume ? { ...target, resume } : { ...target, start: { skill: "kl:create-tdd", parts: ["Go."] } };
}

test("ending a session forces a child that ignores SIGTERM to exit", async () => {
  using folder = tempDir();
  const child = startSession(
    {
      argv: [
        process.execPath,
        "-e",
        `process.on("SIGTERM",()=>{}); await Bun.write("ready",""); await Bun.sleep(12000);`,
      ],
      label: "stubborn",
      oneShot: true,
      env: {},
    },
    { cwd: folder.path, env: {} },
  );
  await eventually(() => existsSync(join(folder.path, "ready")), "the child to install its signal handler");
  await child.end();
  expect(await child.exited).toBe(128 + constants.signals.SIGKILL);
}, 20000);

test("Claude distinguishes a settled offer, a lost take and a withdrawn offer", async () => {
  using folder = tempDir();
  const { submitTell } = HARNESSES.claude;
  const launch = crypto.randomUUID();
  const target = {
    step: "tdd",
    occurrence: "one",
    pane: "p",
    since: "now",
    launch,
    session: "s",
    directory: join(tmpdir(), `keylight-claude-${launch}`),
  };
  const send = (ref: string) => submitTell(target, { ref, message: "words" });
  expect(await send("ae")).toMatchObject({ receipt: "failed", problem: expect.stringContaining("publish") });
  expect(openClaudeTellDirectory(target.launch, "/", folder.path)).toBeUndefined();
  const directory = openClaudeTellDirectory(target.launch, "/artifacts", folder.path)!;
  target.directory = directory;
  try {
    const lost = send("aa");
    const stale = send("ab");
    const started = send("ac");

    for (const ref of ["aa", "ac"]) renameSync(join(directory, `offer-${ref}`), join(directory, `taken-${ref}`));
    rmSync(join(directory, "taken-ac"));
    expect(await started).toEqual({ receipt: "queued" });
    expect(await lost).toMatchObject({ receipt: "uncertain" });
    expect(await stale).toMatchObject({ receipt: "failed", problem: expect.stringContaining("before taking") });
    expect(existsSync(join(directory, "offer-ab"))).toBe(false);
  } finally {
    using copy = tempDir();
    closeClaudeTellDirectory(target.launch, directory, copy.path);
    expect(existsSync(directory)).toBe(true);
    closeClaudeTellDirectory(target.launch, directory, folder.path);
  }
}, 12000);

test("the runner replays complete Claude reports before retiring the owned launch", () => {
  using folder = tempDir();
  using copy = tempDir();
  const launch = crypto.randomUUID();
  const runtime = HARNESSES.claude.tellRuntime!;
  const directory = runtime.open(launch, "/artifacts", folder.path)!;
  const replay = replayHook(folder.path, "tdd", "claude", { launch, occurrence: "one" });
  const report = JSON.stringify({
    kind: "tell-end",
    payload: { session_id: "s", turn_id: "main", outcome: "answer" },
  });
  const path = join(directory, "report-tell-end-main");
  writeFileSync(path, report);
  writeFileSync(`${path}.part`, "{");
  runtime.replay(launch, directory, copy.path, replay);
  expect(existsSync(path)).toBe(true);
  runtime.replay(launch, directory, folder.path, replay);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(`${path}.part`)).toBe(true);
  writeFileSync(path, report);
  runtime.close(launch, directory, folder.path, replay);
  expect(existsSync(directory)).toBe(false);
  const events = eventReader(folder.path, "tdd")();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ event: "tell-end", session: "s", turn: "main", launch, occurrence: "one" });
});

test("a missing temporary directory falls back outside the artifact root", () => {
  using folder = tempDir();
  using _env = scopedEnv({ TMPDIR: join(folder.path, "missing") });
  const launch = crypto.randomUUID();
  const directory = openClaudeTellDirectory(launch, folder.path, folder.path)!;
  expect(directory).toBe(join(homedir(), `keylight-claude-${launch}`));
  closeClaudeTellDirectory(launch, directory, folder.path);
});

describe("preparing a session", () => {
  test("Claude Code: a named session with an id, streamed when headless, resumed by id", () => {
    const claude = HARNESSES.claude;
    const launch: LaunchSettings = { harness: "claude", model: "opus", effort: "high", args: ["--x"] };
    const headless = claude.prepare(request(launch, "headless"));
    expect(headless.argv).toEqual([
      "claude",
      "-p",
      "/kl:create-tdd\n\nGo.",
      "--session-id",
      headless.id as string,
      "--output-format",
      "stream-json",
      "--verbose",
      "--settings",
      claudeSettings(),
      "--permission-mode",
      "auto",
      "--model",
      "opus",
      "--effort",
      "high",
      "--name",
      "demo · tdd",
      "--x",
    ]);
    expect(headless.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(headless).toMatchObject({ oneShot: true, label: "claude · opus · high · headless", env: {} });
    const interactive = claude.prepare(request({ harness: "claude" }, "interactive"));
    expect(interactive.argv).toEqual([
      "claude",
      "/kl:create-tdd\n\nGo.",
      "--session-id",
      interactive.id as string,
      "--settings",
      claudeSettings(),
      "--name",
      "demo · tdd",
    ]);
    const resumed = claude.prepare(request({ harness: "claude", permissions: "plan" }, "interactive", { id: "abc" }));
    expect(resumed).toEqual({
      argv: ["claude", "--resume", "abc", "--settings", claudeSettings(), "--permission-mode", "plan"],
      env: {},
      id: "abc",
      label: "claude · interactive · resuming",
      oneShot: false,
    });
    const told = claude.prepare(
      request({ harness: "claude" }, "interactive", { id: "abc", message: "Mind the cache" }),
    );
    expect(told.argv).toEqual(["claude", "--resume", "abc", "Mind the cache", "--settings", claudeSettings()]);
    expect(namingCommand("Name it.")).toEqual(["claude", "-p", "Name it.", "--model", "haiku"]);
  });

  test("Codex: exec when headless, resume by id, and automatic approval review by default", () => {
    const codex = HARNESSES.codex;
    const launch: LaunchSettings = { harness: "codex", model: "gpt-x", effort: "low", args: ["--search"] };
    expect(codex.prepare(request(launch, "headless"))).toEqual({
      argv: [
        "codex",
        "exec",
        "-m",
        "gpt-x",
        "-c",
        'model_reasoning_effort="low"',
        "--approve-for-me",
        ...NO_QUESTIONS,
        "--add-dir",
        "/s",
        "--search",
        "Run the `kl:create-tdd` skill.\n\nGo.",
      ],
      env: {},
      id: undefined,
      label: "codex · gpt-x · low · headless",
      oneShot: true,
    });
    expect(codex.prepare(request({ harness: "codex", permissions: "read-only" }, "interactive")).argv).toEqual([
      "codex",
      "-s",
      "read-only",
      ...NO_QUESTIONS,
      "--add-dir",
      "/s",
      "Run the `kl:create-tdd` skill.\n\nGo.",
    ]);
    const resumed = codex.prepare(request({ harness: "codex" }, "interactive", { id: "thread-1" }));
    expect(resumed).toMatchObject({
      argv: [
        "codex",
        "resume",
        "--approve-for-me",
        ...NO_QUESTIONS,
        "-c",
        'sandbox_workspace_write.writable_roots=["/s"]',
        "thread-1",
      ],
      id: "thread-1",
    });
    const told = codex.prepare(request({ harness: "codex" }, "interactive", { id: "thread-1", message: "Mind it" }));
    expect(told.argv.slice(-2)).toEqual(["thread-1", "Mind it"]);
  });

  test("a resumed Codex session keeps the writable roots the person configured", () => {
    using home = tempDir();
    using _env = scopedEnv({ CODEX_HOME: home.path });
    writeFileSync(
      join(home.path, "config.toml"),
      '[sandbox_workspace_write]\nwritable_roots = ["/build", "/s", "../shared", "~/cache"]\n',
    );
    writeFileSync(join(home.path, "work.config.toml"), '[sandbox_workspace_write]\nwritable_roots = ["/out"]\n');
    const roots = (launch: LaunchSettings) =>
      HARNESSES.codex
        .prepare(request(launch, "interactive", { id: "thread-1" }))
        .argv.find((arg) => arg.includes("writable"));
    const base = `sandbox_workspace_write.writable_roots=${JSON.stringify(["/build", "/s", join(home.path, "../shared"), "~/cache"])}`;
    expect(roots({ harness: "codex" })).toBe(base);
    expect(roots({ harness: "codex", args: ["-p", "work"] })).toBe(
      'sandbox_workspace_write.writable_roots=["/out","/s"]',
    );
    expect(roots({ harness: "codex", args: ["--profile=none"] })).toBe(base);
  });

  test("the pull request step uses the same default permissions as other steps", () => {
    const pr = (launch: LaunchSettings) =>
      HARNESSES[launch.harness].prepare({ ...request(launch, "headless"), step: "pr" }).argv;
    expect(pr({ harness: "codex" }).slice(0, 7)).toEqual([
      "codex",
      "exec",
      "--approve-for-me",
      ...NO_QUESTIONS,
      "--add-dir",
      "/s",
    ]);
    const claude = pr({ harness: "claude" });
    expect(claude.filter((arg) => arg.startsWith("--"))).toEqual([
      "--session-id",
      "--output-format",
      "--verbose",
      "--settings",
      "--permission-mode",
      "--name",
    ]);
    expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("auto");
  });

  test.each(
    [
      ["-s", "workspace-write"],
      ["-sread-only"],
      ["--sandbox=read-only"],
      ["-a", "never"],
      ["-a=never"],
      ["--ask-for-approval=never"],
      ["--approve-for-me"],
      ["--not-so-yolo"],
      ["--full-auto"],
      ["--yolo"],
      ["--dangerously-bypass-approvals-and-sandbox"],
      ["-c", 'approval_policy="never"'],
      ['-capproval_policy="never"'],
      ['-c=approvals_reviewer="user"'],
      ["--config", 'sandbox_mode="read-only"'],
      ['--config=approvals_reviewer="user"'],
      ["--config=sandbox_workspace_write.network_access=true"],
      ['--config="default_permissions"="profile"'],
    ].map((args) => [args.join(" "), args] as const),
  )("rejects conflicting Codex args: %s", (given, args) => {
    const launch: LaunchSettings = { harness: "codex", args };
    const reported = args[0] === "-s" || args[0] === "-a" ? args[0] : given;
    expect(HARNESSES.codex.prepare(request(launch, "interactive")).launchProblem).toContain(
      `Codex argument ${JSON.stringify(reported)} conflicts`,
    );
  });

  test.each(
    [
      ["-c", "tools.experimental_request_user_input.enabled=true"],
      ["-c", "tools.experimental_request_user_input.enabled=false"],
      ["--config", "tools.experimental_request_user_input={enabled=true}"],
      ["-ctools.experimental_request_user_input.enabled=true"],
      ["-c=tools.experimental_request_user_input.enabled=true"],
      ["--config=tools.experimental_request_user_input.enabled=true"],
      ["-c", '"tools"."experimental_request_user_input".enabled=true'],
      ["-c", "tools={experimental_request_user_input={enabled=true}}"],
    ].map((args) => [args.join(" "), args] as const),
  )("refuses Codex args that set the question tool: %s", (given, args) => {
    const prepared = HARNESSES.codex.prepare(request({ harness: "codex", args: ["--search", ...args] }, "interactive"));
    expect(prepared.launchProblem).toBe(
      `Codex argument ${JSON.stringify(given)} sets the question tool, which keylight turns off for every session. In the Keylight profile, remove it from args.`,
    );
    expect(prepared.argv).not.toContain("--search");
    expect(prepared.argv.filter((arg) => arg.includes("experimental_request_user_input"))).toEqual(
      NO_QUESTIONS.slice(1),
    );
  });

  test.each([[["--settings", "/home/me/extra.json"]], [['--settings={"env":{}}']]])(
    "refuses Claude Code args that replace keylight's settings: %p",
    (args) => {
      const prepared = HARNESSES.claude.prepare(request({ harness: "claude", args: ["--x", ...args] }, "interactive"));
      expect(prepared.launchProblem).toContain(
        'Claude Code argument --settings conflicts with keylight\'s own settings for "tdd"',
      );
      expect(prepared.argv).not.toContain("--x");
      expect(prepared.argv.filter((arg) => arg.startsWith("--settings"))).toEqual(["--settings"]);
    },
  );

  test("passes native Codex profiles and unrelated overrides through", () => {
    const args = [
      "--profile",
      "native",
      "-c",
      "features.shell_snapshot=false",
      "-c",
      "tools.web_search=true",
      "--config=tools.experimental_request_user_input_log=true",
      "--search",
      "--",
      "-c",
      "tools.experimental_request_user_input.enabled=true",
    ];
    const launch: LaunchSettings = { harness: "codex", args };
    const argv = HARNESSES.codex.prepare(request(launch, "interactive")).argv;
    expect(argv.slice(1, -1)).toEqual(["--approve-for-me", ...NO_QUESTIONS, "--add-dir", "/s", ...args]);
  });

  test("only Claude Code takes subagent settings, and only then does the label name them", () => {
    const subagents = { model: "haiku", effort: "low" };
    expect(HARNESSES.claude.prepare(request({ harness: "claude", subagents }, "headless"))).toMatchObject({
      env: {
        CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
        CLAUDE_CODE_SUBAGENT_EFFORT: "low",
      },
      label: "claude · headless · subagents haiku · low",
    });
    expect(
      HARNESSES.claude.prepare(request({ harness: "claude", subagents: { effort: "max" } }, "headless")).env,
    ).toEqual({ CLAUDE_CODE_SUBAGENT_EFFORT: "max" });
    expect(HARNESSES.codex.prepare(request({ harness: "codex", subagents }, "headless"))).toMatchObject({
      env: {},
      label: "codex · headless",
    });
  });
});

test("the Codex Linear read runs without the question tool, as Claude Code's does without any built-in tool", () => {
  expect(linearCommand("codex", "read it").argv.join(" ")).toContain(
    `-s read-only -m gpt-6-luna -c model_reasoning_effort="low" ${NO_QUESTIONS.join(" ")} -c mcp_servers.linear`,
  );
  const claude = linearCommand("claude", "read it").argv;
  expect(claude[claude.indexOf("--tools") + 1]).toBe("");
});

describe("a Claude Code session reading a Linear ticket", () => {
  test("a hook blocks every tool but the two read tools", () => {
    const { argv } = linearCommand("claude", "read it");
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!);
    const [{ matcher, hooks }] = settings.hooks.PreToolUse;
    const blocked = (tool: string) => new RegExp(matcher).test(tool);
    expect(hooks).toEqual([{ type: "command", command: expect.stringContaining("exit 2") }]);
    expect([LINEAR_TOOLS.claude.issue, LINEAR_TOOLS.claude.comments].filter(blocked)).toEqual([]);
    const others = [
      "mcp__plugin_linear_linear__save_issue",
      `${LINEAR_TOOLS.claude.issue}s`,
      "Bash",
      "mcp__other__get_issue",
    ];
    expect(others.filter(blocked)).toEqual(others);
  });
});

describe("preparing a supervised session", () => {
  const supervised = (launch: LaunchSettings, mode: Step["mode"], resume?: SessionRequest["resume"]) => ({
    ...request(launch, mode, resume),
    supervised: true,
  });
  const CLAUDE_SETTINGS = claudeSettings({
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "keylight step event prompt" }] }],
    Stop: [{ hooks: [{ type: "command", command: "keylight step event turn-end" }] }],
    PermissionRequest: [{ hooks: [{ type: "command", command: "keylight step event permission" }] }],
    PostToolUse: [{ hooks: [{ type: "command", command: "keylight step event tool-end" }] }],
    PostToolUseFailure: [{ hooks: [{ type: "command", command: "keylight step event tool-end" }] }],
    PostToolBatch: [{ hooks: [{ type: "command", command: "keylight step event tool-batch" }] }],
    Notification: [
      {
        matcher: "permission_prompt",
        hooks: [{ type: "command", command: "keylight step event permission-prompt" }],
      },
    ],
  });
  const CODEX_HOOKS = [
    "-c",
    'hooks.UserPromptSubmit=[{hooks=[{type="command",command="keylight step event prompt",timeout=30}]}]',
    "-c",
    'hooks.Stop=[{hooks=[{type="command",command="keylight step event turn-end",timeout=30}]}]',
    "-c",
    'hooks.PermissionRequest=[{hooks=[{type="command",command="keylight step event permission",timeout=30}]}]',
    "-c",
    'hooks.PostToolUse=[{hooks=[{type="command",command="keylight step event tool-end",timeout=30}]}]',
  ];

  test("Claude Code: an ordinary session with the hooks, autonomous ones permitted as headless ones are", () => {
    const launch: LaunchSettings = { harness: "claude", model: "opus" };
    const autonomous = HARNESSES.claude.prepare(supervised(launch, "headless"));
    expect(autonomous).toEqual({
      argv: [
        "claude",
        "/kl:create-tdd\n\nGo.",
        "--session-id",
        autonomous.id as string,
        "--settings",
        CLAUDE_SETTINGS,
        "--plugin-dir",
        join(import.meta.dir, "../claude-tell-mod"),
        "--permission-mode",
        "auto",
        "--model",
        "opus",
        "--name",
        "demo · tdd",
      ],
      env: { KEYLIGHT_HARNESS: "claude" },
      id: autonomous.id,
      label: "claude · opus · autonomous",
      oneShot: false,
    });
    const resumed = HARNESSES.claude.prepare(supervised(launch, "interactive", { id: "s1", message: "Go on." }));
    expect(resumed.argv).toEqual([
      "claude",
      "--resume",
      "s1",
      "Go on.",
      "--settings",
      CLAUDE_SETTINGS,
      "--plugin-dir",
      join(import.meta.dir, "../claude-tell-mod"),
      "--model",
      "opus",
    ]);
    expect(resumed.label).toBe("claude · opus · interactive · resuming");
  });

  test("Codex: the same hooks and default permissions on fresh and resumed launches", () => {
    const launch: LaunchSettings = { harness: "codex" };
    expect(HARNESSES.codex.prepare(supervised(launch, "headless"))).toEqual({
      argv: [
        "codex",
        "--approve-for-me",
        ...NO_QUESTIONS,
        ...CODEX_HOOKS,
        "--add-dir",
        "/s",
        "Run the `kl:create-tdd` skill.\n\nGo.",
      ],
      env: { KEYLIGHT_HARNESS: "codex" },
      id: undefined,
      label: "codex · autonomous",
      oneShot: false,
    });
    expect(HARNESSES.codex.prepare(supervised(launch, "interactive", { id: "t1" })).argv).toEqual([
      "codex",
      "resume",
      "--approve-for-me",
      ...NO_QUESTIONS,
      ...CODEX_HOOKS,
      "-c",
      'sandbox_workspace_write.writable_roots=["/s"]',
      "t1",
    ]);
  });

  test("Codex: explicit workspace-write keeps the autonomous approval policy, including on resume", () => {
    const launch: LaunchSettings = { harness: "codex", permissions: "workspace-write" };
    const expected = ["-s", "workspace-write", "-a", "never"];
    expect(HARNESSES.codex.prepare(supervised(launch, "headless")).argv.slice(1, 5)).toEqual(expected);
    expect(HARNESSES.codex.prepare(supervised(launch, "headless", { id: "t1" })).argv.slice(2, 6)).toEqual(expected);
    expect(HARNESSES.codex.prepare(supervised(launch, "interactive")).argv.slice(1, 4)).toEqual([
      "-s",
      "workspace-write",
      "-c",
    ]);
  });

  test("a supervised session's commands find its harness in the environment", () => {
    expect(stepHarness({ KEYLIGHT_HARNESS: "codex" })).toBe(HARNESSES.codex);
    expect(stepHarness({ KEYLIGHT_HARNESS: "toString" })).toBeUndefined();
    expect(stepHarness({})).toBeUndefined();
  });
});

describe.serial("an interactive Codex session", () => {
  test("whose checkout is removed while it runs ends with nothing to resume", async () => {
    using harness = fakeHarness();
    using checkout = tempDir();
    harness.plan({ tdd: [{ codexSessions: ["thread-1"] }] });
    const session = { argv: ["sh", "-c", 'codex && rm -rf "$0"', checkout.path], env: {}, label: "", oneShot: false };
    const result = await HARNESSES.codex.run(session, {
      cwd: checkout.path,
      env: { ...(process.env as Record<string, string>), KEYLIGHT_STEP: "tdd" },
      log: () => join(checkout.path, "log"),
    });
    expect(result).toEqual({ id: undefined });
  });
});

/** The permission modes each CLI names in its permission option's description. */
const CHOICES: Record<string, string> = {
  "--permission-mode <mode>": '(choices: "acceptEdits", "auto", "dontAsk")',
};

/**
 * Help text in the shape both CLIs print: the command's usage, then options
 * with their descriptions after them.
 */
function helpListing(command: string, options: string[]): string {
  const lines = options.flatMap((option) => [
    `  ${option.padEnd(30)}  What it does`,
    ...(CHOICES[option] ? [`${" ".repeat(32)}${CHOICES[option]}`] : []),
  ]);
  return [
    `Usage: ${command} [options]`,
    "",
    "Options:",
    ...lines,
    "                                --resume <id>, mentioned in a description",
    "",
  ].join("\n");
}

const CLAUDE_OPTIONS = [
  "-p, --print",
  "--session-id <uuid>",
  "--output-format <format>",
  "--verbose",
  "--permission-mode <mode>",
  "--model <model>",
  "--effort <level>",
  "-n, --name <name>",
  "-r, --resume [value]",
  "--settings <file-or-json>",
  "--plugin-dir <path>",
  "--tools <tools...>",
  "--allowedTools, --allowed-tools <tools...>",
  "--json-schema <schema>",
  "--restricted",
  "--strict-mcp-config",
  "--permission-prompts <mode>",
  "--add-dir <directories...>",
];
const CODEX_OPTIONS = [
  "-c, --config <key=value>",
  "-m, --model <MODEL>",
  "-s, --sandbox <SANDBOX_MODE>",
  "    --add-dir <DIR>",
  "-a, --ask-for-approval <APPROVAL_POLICY>",
  "    --approve-for-me",
  "    --json",
  "    --output-schema <FILE>",
  "-o, --output-last-message <FILE>",
  "    --disable <FEATURE>",
  "    --dangerously-bypass-hook-trust",
  "-C, --cd <DIR>",
];

async function checkHarness(): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, CHECK], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

describe.serial("check:harness", () => {
  test("passes when each CLI's help lists every flag keylight passes it", async () => {
    using harness = fakeHarness();
    harness.help("claude", helpListing("claude", CLAUDE_OPTIONS));
    for (const command of ["codex", "codex exec", "codex resume"]) {
      harness.help(command, helpListing(command, CODEX_OPTIONS));
    }
    harness.help("codex queue", helpListing("codex queue", ["    --thread <THREAD>", "    --message <TEXT>"]));

    const result = await checkHarness();
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "ok    claude headless: -p --session-id --output-format --verbose --settings --permission-mode",
    );
    expect(result.stdout).toContain("ok    codex headless: -m -c --approve-for-me --add-dir  (`codex exec --help`)");
    expect(result.stdout).toContain("ok    codex waking a supervisor: --thread --message  (`codex queue --help`)");
    expect(result.stdout).toContain(
      "ok    codex reopened with a message: -m -c --approve-for-me  (`codex resume --help`)",
    );
    expect(result.stdout).toContain(
      "ok    codex supervised pr step, default permissions: --approve-for-me -c --add-dir  (`codex --help`)",
    );
    expect(result.stdout).toContain(
      "ok    claude reading a Linear ticket: -p --model --output-format --verbose --tools --permission-mode --allowedTools --settings dontAsk  (`claude --help`)",
    );
    expect(result.stdout).toContain("ok    codex reading a Linear ticket: --json -s -m -c  (`codex exec --help`)");
    expect(result.stdout).toContain(
      "ok    claude reviewer, resumed: -p --output-format --json-schema --resume --model --effort --restricted --strict-mcp-config --tools --permission-mode --permission-prompts --settings --add-dir dontAsk  (`claude --help`)",
    );
    expect(result.stdout).toContain("ok    codex reviewer: --json -m -c --output-schema -o  (`codex exec --help`)");
    expect(result.stdout).toContain(
      "ok    codex native reviewer, resumed: -m -c --disable --dangerously-bypass-hook-trust -C  (`codex resume --help`)",
    );
    expect(result.stdout.trim().split("\n")).toHaveLength(35);
    expect(harness.launches()).toEqual([]);
  });

  test("reports each command whose CLI no longer lists a flag, and a help command that fails", async () => {
    using harness = fakeHarness();
    harness.help(
      "claude",
      helpListing(
        "claude",
        CLAUDE_OPTIONS.filter((option) => !option.startsWith("-r,")),
      ),
    );
    harness.help("codex", helpListing("codex", CODEX_OPTIONS));
    harness.help(
      "codex exec",
      helpListing(
        "codex exec",
        CODEX_OPTIONS.filter((option) => !option.includes("--approve-for-me")),
      ),
    );

    const result = await checkHarness();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "FAIL  claude interactive, resumed: `claude --help` does not list --resume\n" +
        '      claude --resume 00000000-0000-4000-8000-000000000000 --settings {"permissions":{"additionalDirectories":["/FOLDER"],"deny":["AskUserQuestion"]}} --permission-mode PERMISSIONS',
    );
    expect(result.stderr).toContain(
      "FAIL  codex headless: `codex exec --help` does not list --approve-for-me\n      codex exec -m MODEL",
    );
    expect(result.stderr).toContain(
      'FAIL  codex interactive, resumed: `codex resume --help` exited with status 2: error: unrecognized subcommand in "codex resume"\n',
    );
    expect(result.stdout).toContain("ok    claude headless:");
    expect(result.stdout).toContain("ok    codex interactive:");
  });

  test("reports a permission mode keylight picks that the CLI no longer names for its permission option", async () => {
    using harness = fakeHarness();
    harness.help(
      "claude",
      helpListing("claude", [...CLAUDE_OPTIONS, "--autocompact <auto|tokens>"]).replace('"auto"', '"default"'),
    );
    for (const command of ["codex", "codex exec", "codex resume"]) {
      harness.help(command, helpListing(command, CODEX_OPTIONS));
    }

    const result = await checkHarness();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "FAIL  claude supervised pr step, default permissions: `claude --help` does not list --permission-mode auto\n",
    );
  });

  test("fails a subcommand whose help is the top-level help, as Codex prints for one it does not know", async () => {
    using harness = fakeHarness();
    harness.help("claude", helpListing("claude", CLAUDE_OPTIONS));
    for (const command of ["codex", "codex exec", "codex resume"]) {
      harness.help(command, helpListing("codex", CODEX_OPTIONS));
    }

    const result = await checkHarness();
    expect(result.code).toBe(1);
    for (const [mode, command] of [
      ["codex headless", "codex exec"],
      ["codex interactive, resumed", "codex resume"],
    ]) {
      expect(result.stderr).toContain(
        `FAIL  ${mode}: \`${command} --help\` printed no usage for \`${command}\`: Usage: codex [options]\n`,
      );
    }
    expect(result.stdout).toContain("ok    codex interactive:");
  });
});
