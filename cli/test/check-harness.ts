#!/usr/bin/env bun
// bun run check:harness: every flag keylight passes to Claude Code and Codex
// is still one the installed CLI lists in its help, and so is each permission
// mode keylight picks itself. The commands come from cli/harness.ts, the code
// the runner launches with, for each mode keylight uses, with every option
// keylight itself can emit set. No session starts.

import { HARNESSES, namingCommand, queueCommand, type Resumption, type SessionRequest } from "../harness";
import { reopenedSession } from "../reopen";
import type { Launch, Step } from "../settings";

const MESSAGE = "MESSAGE";
const SESSION = "00000000-0000-4000-8000-000000000000";

interface Command {
  mode: string;
  argv: string[];
  /** Values keylight picks for a flag, which the help must name. */
  values?: string[];
}

const LAUNCH = { model: "MODEL", effort: "EFFORT", permissions: "PERMISSIONS" };

function sessionArgv(
  harness: Launch["harness"],
  mode: Step["mode"],
  resume?: Resumption,
  supervised = false,
  { step = "STEP", launch = LAUNCH }: { step?: string; launch?: Partial<Launch> } = {},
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

const PERMISSIONS_FLAG = { claude: "--permission-mode", codex: "-s" };

/** The built-in pull request step under a profile that names no permissions, which keylight picks per harness. */
function prStep(harness: Launch["harness"]): Command {
  const argv = sessionArgv(harness, "headless", undefined, true, { step: "pr", launch: {} });
  const values = [argv[argv.indexOf(PERMISSIONS_FLAG[harness]) + 1]!];
  return { mode: `${harness} supervised pr step, default permissions`, argv, values };
}

const COMMANDS: Command[] = [
  { mode: "claude naming", argv: namingCommand(MESSAGE) },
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
        { step: "STEP", task: "TASK", folder: "/FOLDER", launch: { harness, ...LAUNCH } },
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
    prStep(harness),
  ]),
];

/** The program and subcommands: the words before the first flag or the message. */
function helpCommand(argv: string[]): string[] {
  const end = argv.findIndex((arg) => arg.startsWith("-") || arg.includes(MESSAGE) || arg === SESSION);
  return argv.slice(0, end === -1 ? argv.length : end);
}

/**
 * The option names help text defines. An option's line is indented at most
 * four columns past the least-indented one, as a long option without a short
 * form is; a line indented further that starts with a flag continues another
 * option's description, so it defines nothing.
 */
function advertised(help: string): Set<string> {
  const optionLines = help.split("\n").filter((line) => /^\s+-/.test(line));
  const indent = Math.min(...optionLines.map((line) => line.search(/\S/)));
  const names = new Set<string>();
  for (const line of optionLines) {
    if (line.search(/\S/) > indent + 4) continue;
    const spec = line.trim().split(/\s{2,}/)[0] ?? "";
    for (const match of spec.matchAll(/(?:^|[\s,])(--?\w[\w-]*)/g)) names.add(match[1] as string);
  }
  return names;
}

type Help = { options: Set<string>; text: string } | { problem: string };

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
    else read = { options: advertised(help), text: help };
  } catch {
    read = { problem: `${command[0]} is not installed` };
  }
  helpTexts.set(key, read);
  return read;
}

let failed = false;
for (const { mode, argv, values = [] } of COMMANDS) {
  const command = helpCommand(argv);
  const help = readHelp(command);
  const flags = [...new Set(argv.filter((arg) => /^--?\w/.test(arg)))];
  const missing =
    "options" in help
      ? [...flags.filter((flag) => !help.options.has(flag)), ...values.filter((value) => !help.text.includes(value))]
      : [];
  const problem =
    "problem" in help
      ? help.problem
      : missing.length && `\`${command.join(" ")} --help\` does not list ${missing.join(", ")}`;
  if (!problem) {
    console.log(`ok    ${mode}: ${[...flags, ...values].join(" ")}  (\`${command.join(" ")} --help\`)`);
    continue;
  }
  failed = true;
  console.error(`FAIL  ${mode}: ${problem}\n      ${argv.join(" ")}`);
}
process.exit(failed ? 1 : 0);
