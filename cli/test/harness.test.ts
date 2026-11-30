// The Claude Code and Codex harnesses: the session commands each builds, and
// `check:harness`, which holds those commands against each CLI's help, run
// here against fake CLIs whose help a test writes.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { HARNESSES, namingCommand, type Resumption, type SessionRequest } from "../harness";
import type { Launch, Step } from "../settings";
import { fakeHarness, tempDir } from "./support";

const CHECK = join(import.meta.dir, "check-harness.ts");

function request(launch: Launch, mode: Step["mode"], resume?: Resumption): SessionRequest {
  const target = { step: "tdd", task: "demo", folder: "/s", mode, launch };
  return resume ? { ...target, resume } : { ...target, start: { skill: "kl:create-tdd", parts: ["Go."] } };
}

describe("preparing a session", () => {
  test("Claude Code: a named session with an id, streamed when headless, resumed by id", () => {
    const claude = HARNESSES.claude;
    const launch: Launch = { harness: "claude", model: "opus", effort: "high", args: ["--x"] };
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
      "--permission-mode",
      "auto",
      "--model",
      "opus",
      "--effort",
      "high",
      "--name",
      "demo · tdd",
      "--x",
      "--add-dir",
      "/s",
    ]);
    expect(headless.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(headless).toMatchObject({ headless: true, label: "claude · opus · high · headless", env: {} });
    const interactive = claude.prepare(request({ harness: "claude" }, "interactive"));
    expect(interactive.argv).toEqual([
      "claude",
      "/kl:create-tdd\n\nGo.",
      "--session-id",
      interactive.id as string,
      "--name",
      "demo · tdd",
      "--add-dir",
      "/s",
    ]);
    const resumed = claude.prepare(request({ harness: "claude", permissions: "plan" }, "interactive", { id: "abc" }));
    expect(resumed).toEqual({
      argv: ["claude", "--resume", "abc", "--permission-mode", "plan", "--add-dir", "/s"],
      env: {},
      id: "abc",
      label: "claude · interactive · resuming",
      headless: false,
    });
    const told = claude.prepare(
      request({ harness: "claude" }, "interactive", { id: "abc", message: "Mind the cache" }),
    );
    expect(told.argv).toEqual(["claude", "--resume", "abc", "Mind the cache", "--add-dir", "/s"]);
    expect(namingCommand("Name it.")).toEqual(["claude", "-p", "Name it.", "--model", "haiku"]);
  });

  test("Codex: exec when headless, resume by id, and a writable sandbox unless the profile names one", () => {
    const codex = HARNESSES.codex;
    const launch: Launch = { harness: "codex", model: "gpt-x", effort: "low", args: ["--search"] };
    expect(codex.prepare(request(launch, "headless"))).toEqual({
      argv: [
        "codex",
        "exec",
        "-m",
        "gpt-x",
        "-c",
        'model_reasoning_effort="low"',
        "-s",
        "workspace-write",
        "--add-dir",
        "/s",
        "--search",
        "Run the `kl:create-tdd` skill.\n\nGo.",
      ],
      env: {},
      id: undefined,
      label: "codex · gpt-x · low · headless",
      headless: true,
    });
    expect(codex.prepare(request({ harness: "codex", permissions: "read-only" }, "interactive")).argv).toEqual([
      "codex",
      "-s",
      "read-only",
      "--add-dir",
      "/s",
      "Run the `kl:create-tdd` skill.\n\nGo.",
    ]);
    const resumed = codex.prepare(request({ harness: "codex" }, "interactive", { id: "thread-1" }));
    expect(resumed).toMatchObject({
      argv: ["codex", "resume", "-s", "workspace-write", "--add-dir", "/s", "thread-1"],
      id: "thread-1",
    });
    const told = codex.prepare(request({ harness: "codex" }, "interactive", { id: "thread-1", message: "Mind it" }));
    expect(told.argv.slice(-2)).toEqual(["thread-1", "Mind it"]);
  });

  test("only Claude Code takes sub-agent settings, and only then does the label name them", () => {
    const subagents = { model: "haiku", effort: "low" };
    expect(HARNESSES.claude.prepare(request({ harness: "claude", subagents }, "headless"))).toMatchObject({
      env: {
        CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
        CLAUDE_CODE_SUBAGENT_EFFORT: "low",
      },
      label: "claude · headless · sub-agents haiku · low",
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

describe.serial("an interactive Codex session", () => {
  test("whose checkout is removed while it runs ends with nothing to resume", async () => {
    using harness = fakeHarness();
    using checkout = tempDir();
    harness.plan({ tdd: [{ codexSessions: ["thread-1"] }] });
    const session = { argv: ["sh", "-c", 'codex && rm -rf "$0"', checkout.path], env: {}, label: "", headless: false };
    const result = await HARNESSES.codex.run(session, {
      cwd: checkout.path,
      env: { ...(process.env as Record<string, string>), KEYLIGHT_STEP: "tdd" },
      log: () => join(checkout.path, "log"),
    });
    expect(result).toEqual({ id: undefined });
  });
});

/** Help text in the shape both CLIs print: the command's usage, then options with their descriptions after them. */
function helpListing(command: string, options: string[]): string {
  const lines = options.map((option) => `  ${option.padEnd(30)}What it does`);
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
  "--add-dir <directories...>",
  "-r, --resume [value]",
];
const CODEX_OPTIONS = [
  "-c, --config <key=value>",
  "-m, --model <MODEL>",
  "-s, --sandbox <SANDBOX_MODE>",
  "    --add-dir <DIR>",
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

    const result = await checkHarness();
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "ok    claude headless: -p --session-id --output-format --verbose --permission-mode",
    );
    expect(result.stdout).toContain("ok    codex headless: -m -c -s --add-dir  (`codex exec --help`)");
    expect(result.stdout.trim().split("\n")).toHaveLength(9);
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
        CODEX_OPTIONS.filter((option) => !option.startsWith("-s,")),
      ),
    );

    const result = await checkHarness();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "FAIL  claude interactive, resumed: `claude --help` does not list --resume\n" +
        "      claude --resume 00000000-0000-4000-8000-000000000000 --permission-mode PERMISSIONS",
    );
    expect(result.stderr).toContain(
      "FAIL  codex headless: `codex exec --help` does not list -s\n      codex exec -m MODEL",
    );
    expect(result.stderr).toContain(
      'FAIL  codex interactive, resumed: `codex resume --help` exited with status 2: error: unrecognized subcommand in "codex resume"\n',
    );
    expect(result.stdout).toContain("ok    claude headless:");
    expect(result.stdout).toContain("ok    codex interactive:");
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
