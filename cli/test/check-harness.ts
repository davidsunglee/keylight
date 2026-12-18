#!/usr/bin/env bun

// bun run check:harness: every flag the CLI passes to Claude Code and Codex
// is still one the installed CLI lists in its help, and so is each permission
// mode keylight picks itself. The commands come from cli/harness/, the code
// the runner launches with, for each mode keylight uses, with every option
// keylight itself can emit set, and from the review-loop runtime's headless
// and native reviewer commands. A flag the help lists but the CLI is known to
// refuse in that command fails too. No session starts.

import { codexHookArgs } from "../../plugin/skills/review-loop/scripts/harness";
import { nativeHooks } from "../../plugin/skills/review-loop/scripts/native-review";
import {
  nativeClaudeCommand,
  nativeCodexArgv,
  reviewerCommand,
} from "../../plugin/skills/review-loop/scripts/reviewer-session";
import { HARNESSES, linearCommand, namingCommand, type SessionRequest } from "../harness";
import { queueCommand } from "../harness/codex";
import { reopenedSession } from "../reopen";
import type { LaunchSettings, Step } from "../settings";

const MESSAGE = "MESSAGE";
const SESSION = "00000000-0000-4000-8000-000000000000";

interface Command {
  mode: string;
  argv: string[];
  /** A value keylight picks for a flag, which the help must name in that flag's description. */
  picked?: { flag: string; value: string };
}

const LAUNCH = { model: "MODEL", effort: "EFFORT" };
const EXPLICIT = { ...LAUNCH, permissions: "PERMISSIONS" };

function sessionArgv(
  harness: LaunchSettings["harness"],
  mode: Step["mode"],
  resume?: SessionRequest["resume"],
  supervised = false,
  {
    step = "STEP",
    launch = harness === "claude" ? EXPLICIT : LAUNCH,
  }: { step?: string; launch?: Partial<LaunchSettings> } = {},
): string[] {
  const target = {
    step,
    task: "TASK",
    folder: "/FOLDER",
    mode,
    launch: { harness, ...launch },
    supervised,
  };
  const request: SessionRequest = resume ? { ...target, resume } : { ...target, start: { skill: MESSAGE, parts: [] } };
  return HARNESSES[harness].prepare(request).argv;
}

/**
 * A round's reviewer command. Codex's runs through reviewer.sh, which adds its
 * own fixed `codex exec` flags; the flags the runtime passes after them are the
 * ones checked here.
 */
function reviewerArgv(harness: LaunchSettings["harness"], resumed: boolean): string[] {
  const conversation = resumed ? { resume: SESSION } : harness === "claude" ? { start: SESSION } : undefined;
  const argv = reviewerCommand(
    "/CHECKOUT",
    { reviewer: { harness, ...LAUNCH }, prompt: "/TASK/reviews/01-review-prompt-BOUNDARY.md" },
    { prompt: MESSAGE, conversation, output: "/OUTPUT", reviewSkill: "/CLAUDE/skills/code-review" },
  );
  return harness === "codex" ? ["codex", "exec", ...argv.slice(3)] : argv;
}

/**
 * A native reviewer's command, opening in a pane. Codex's policy arguments are
 * the overrides and features it verifies through the app server, given here in
 * their form without asking it.
 */
function nativeReviewerArgv(harness: LaunchSettings["harness"], resumed: boolean): string[] {
  const review = {
    reviewer: { harness, ...LAUNCH },
    prompt: "/TASK/reviews/01-review-prompt-BOUNDARY.md",
  } as Parameters<typeof nativeClaudeCommand>[0];
  const conversation = resumed ? { resume: SESSION } : harness === "claude" ? { start: SESSION } : undefined;
  if (harness === "claude") {
    const target = { harness, launchId: "L", writable: "/W", captures: "/C", destination: { file: "/E" } } as const;
    return nativeClaudeCommand(review, target, conversation, MESSAGE, "/CLAUDE/skills/code-review").argv;
  }
  const policy = ["-c", 'approval_policy="never"', "--disable", "apps", ...codexHookArgs(nativeHooks("codex"), 30)];
  return nativeCodexArgv("/CHECKOUT", review, policy, conversation, MESSAGE);
}

const COMMANDS: Command[] = [
  { mode: "claude naming", argv: namingCommand(MESSAGE) },
  {
    mode: "claude reading a Linear ticket",
    argv: linearCommand("claude", MESSAGE).argv,
    picked: { flag: "--permission-mode", value: "dontAsk" },
  },
  { mode: "codex reading a Linear ticket", argv: linearCommand("codex", MESSAGE).argv },
  { mode: "codex waking a supervisor", argv: queueCommand(SESSION, MESSAGE) },
  ...(["claude", "codex"] as const).flatMap((harness) => [
    { mode: `${harness} headless`, argv: sessionArgv(harness, "headless") },
    { mode: `${harness} interactive`, argv: sessionArgv(harness, "interactive") },
    { mode: `${harness} interactive, resumed`, argv: sessionArgv(harness, "interactive", { id: SESSION }) },
    {
      mode: `${harness} interactive, resumed with a message`,
      argv: sessionArgv(harness, "interactive", { id: SESSION, message: MESSAGE }),
    },
    {
      mode: `${harness} reopened with a message`,
      argv: reopenedSession(
        {
          step: "STEP",
          task: "TASK",
          folder: "/FOLDER",
          launch: { harness, ...(harness === "claude" ? EXPLICIT : LAUNCH) },
        },
        SESSION,
        MESSAGE,
      ).argv,
    },
    ...(["headless", "interactive"] as const).flatMap((mode) => [
      { mode: `${harness} supervised ${mode}`, argv: sessionArgv(harness, mode, undefined, true) },
      {
        mode: `${harness} supervised ${mode}, resumed with a message`,
        argv: sessionArgv(harness, mode, { id: SESSION, message: MESSAGE }, true),
      },
    ]),
    ...[false, true].map((resumed) => ({
      mode: `${harness} reviewer${resumed ? ", resumed" : ""}`,
      argv: reviewerArgv(harness, resumed),
      ...(harness === "claude" && { picked: { flag: "--permission-mode", value: "dontAsk" } }),
    })),
    ...[false, true].map((resumed) => ({
      mode: `${harness} native reviewer${resumed ? ", resumed" : ""}`,
      argv: nativeReviewerArgv(harness, resumed),
      ...(harness === "claude" && { picked: { flag: "--permission-mode", value: "dontAsk" } }),
    })),
    {
      mode: `${harness} supervised pr step, default permissions`,
      argv: sessionArgv(harness, "headless", undefined, true, { step: "pr", launch: {} }),
      ...(harness === "claude" && { picked: { flag: "--permission-mode", value: "auto" } }),
    },
  ]),
  ...(
    [
      [false, false],
      [true, false],
      [true, true],
    ] as const
  ).map(([supervised, resumed]) => ({
    mode: `codex ${supervised ? "supervised " : ""}headless${resumed ? ", resumed" : ""}, explicit permissions`,
    argv: sessionArgv("codex", "headless", resumed ? { id: SESSION } : undefined, supervised, {
      launch: EXPLICIT,
    }),
  })),
];

/**
 * Flags a subcommand's help lists but the CLI refuses where keylight would
 * pass them, so the help alone cannot catch their return.
 */
const REFUSED: Record<string, { flag: string; why: string }[]> = {
  "codex resume": [{ flag: "--add-dir", why: "Codex refuses before it resumes a session" }],
};

/** The program and subcommands: the words before the first flag or the message. */
function helpCommand(argv: string[]): string[] {
  const end = argv.findIndex((arg) => arg.startsWith("-") || arg.includes(MESSAGE) || arg === SESSION);
  return argv.slice(0, end === -1 ? argv.length : end);
}

/**
 * The options help text defines, each with its description: the lines from
 * the one naming it to the next option or heading. An option's line is
 * indented at most four columns past the least-indented one, as a long option
 * without a short form is; a line indented further that starts with a flag
 * continues another option's description, so it defines nothing.
 */
function advertised(help: string): Map<string, string> {
  const lines = help.split("\n");
  const indent = Math.min(...lines.filter((line) => /^\s+-/.test(line)).map((line) => line.search(/\S/)));
  const options = new Map<string, string>();
  let current: string[] = [];
  for (const line of lines) {
    if (/^\S/.test(line)) current = [];
    else if (/^\s+-/.test(line) && line.search(/\S/) <= indent + 4) {
      const spec = line.trim().split(/\s{2,}/)[0] ?? "";
      current = [...spec.matchAll(/(?:^|[\s,])(--?\w[\w-]*)/g)].map((match) => match[1] as string);
    }
    for (const name of current) options.set(name, `${options.get(name) ?? ""}${line}\n`);
  }
  return options;
}

/** Whether `description` names `value` as a word of its own, not inside another such as `auto-memory`. */
const names = (description: string | undefined, value: string) => (description ?? "").split(/[^\w-]+/).includes(value);

type Help = { options: Map<string, string> } | { problem: string };

const helpTexts = new Map<string, Help>();

function readHelp(command: string[]): Help {
  const key = command.join(" ");
  const known = helpTexts.get(key);
  if (known) return known;
  let read: Help;
  try {
    const result = Bun.spawnSync([...command, "--help"], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const why = result.stderr.toString().trim().split("\n").at(-1);
    const help = result.stdout.toString();
    // Codex answers an unknown subcommand's --help with its own help and status 0.
    const usage = /^Usage:\s+(.*)$/m.exec(help)?.[1] ?? "";
    if (result.exitCode !== 0)
      read = { problem: `\`${key} --help\` exited with status ${result.exitCode}${why ? `: ${why}` : ""}` };
    else if (!`${usage} `.startsWith(`${key} `))
      read = { problem: `\`${key} --help\` printed no usage for \`${key}\`${usage ? `: Usage: ${usage}` : ""}` };
    else read = { options: advertised(help) };
  } catch {
    read = { problem: `${command[0]} is not installed` };
  }
  helpTexts.set(key, read);
  return read;
}

let failed = false;
for (const { mode, argv, picked } of COMMANDS) {
  const command = helpCommand(argv);
  const help = readHelp(command);
  const flags = [...new Set(argv.filter((arg) => /^--?\w/.test(arg)))];
  const values = picked ? [picked.value] : [];
  const missing =
    "options" in help
      ? [
          ...flags.filter((flag) => !help.options.has(flag)),
          ...(picked && !names(help.options.get(picked.flag), picked.value) ? [`${picked.flag} ${picked.value}`] : []),
        ]
      : [];
  const refused = (REFUSED[command.join(" ")] ?? []).filter(({ flag }) => flags.includes(flag));
  const problem =
    "problem" in help
      ? help.problem
      : missing.length
        ? `\`${command.join(" ")} --help\` does not list ${missing.join(", ")}`
        : refused.map(({ flag, why }) => `passes ${flag}, which ${why}`).join("; ");
  if (!problem) {
    console.log(`ok    ${mode}: ${[...flags, ...values].join(" ")}  (\`${command.join(" ")} --help\`)`);
    continue;
  }
  failed = true;
  console.error(`FAIL  ${mode}: ${problem}\n      ${argv.join(" ")}`);
}
process.exit(failed ? 1 : 0);
