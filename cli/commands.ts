// Handlers return their exit status; only the entry ends the process, apart
// from `viewer serve` on SIGTERM.

import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { step } from "./commands/step";
import { task } from "./commands/task";
import { viewer } from "./commands/viewer";
import { type Config, type ConfigFlags, loadConfig } from "./config";
import { nextLine, shellQuote } from "./say";
import { ConfigError } from "./settings";
import { TaskError } from "./task";

export interface Option {
  /** What the option's value stands for, e.g. "STEP". Without one, the option is a switch. */
  value?: string;
  about: string;
}

export interface Command {
  summary: string;
  /** The positional arguments, e.g. "<kind> <slug>". Without them, the command takes none. */
  args?: string;
  options?: Record<string, Option>;
  /** Lines printed after the options in the command's own help. */
  details?: string[];
  run: (invocation: Invocation) => number | Promise<number>;
}

export interface Entity {
  commands: Record<string, Command>;
  /** A line printed at the end of the entity's help. */
  note?: string;
}

export interface Invocation {
  positionals: string[];
  /** --task, or KEYLIGHT_TASK. */
  task?: string;
  /** A declared option's value, or undefined when it was not given. */
  value(name: string): string | undefined;
  /** Whether a declared switch was given. */
  has(name: string): boolean;
  /** Loaded on first use, so help works whatever the settings say. */
  readonly config: Config;
}

const SHARED_OPTIONS: Record<keyof ConfigFlags, Option> = {
  root: { value: "DIR", about: "the artifact root; KEYLIGHT_ROOT, default ~/Artifacts" },
  port: { value: "N", about: "the viewer's port; KEYLIGHT_PORT, default 4747" },
  "public-url": { value: "URL", about: "the base of printed links, such as a Tailscale address; KEYLIGHT_PUBLIC_URL" },
  config: {
    value: "DIR",
    about: "settings, prompts and themes; KEYLIGHT_CONFIG, default $XDG_CONFIG_HOME/keylight or ~/.config/keylight",
  },
};

const ENTITIES: Record<string, Entity> = { task, step, viewer };

const RENAMED: Record<string, string> = {
  start: "task start",
  run: "task run",
  status: "task status",
  worktree: "task worktree",
  scratch: "task scratch",
  "task new": "task link",
  gate: "step gate",
  serve: "viewer serve",
  stop: "viewer stop",
  view: "viewer open",
  url: "viewer url",
};

const isHelp = (word: string | undefined) => word === "--help" || word === "-h";

/** Runs `keylight <argv>` and returns its exit status. `viewer serve` returns while its viewer goes on listening. */
export async function runCommand(argv: string[]): Promise<number> {
  const [name, verb, ...rest] = argv;
  if (name === undefined || name === "help" || isHelp(name)) return printHelp(topHelp());
  if (name.startsWith("-")) return refuseOptionFirst(name, "keylight <entity> <command>", "keylight --help");
  const entity = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined;
  if (!entity) return refuseUnknown(name, argv.slice(1), "keylight --help");
  if (verb === undefined || isHelp(verb)) return printHelp(entityHelp(name, entity));
  if (verb.startsWith("-")) return refuseOptionFirst(verb, `keylight ${name} <command>`, `keylight ${name} --help`);
  const command = Object.hasOwn(entity.commands, verb) ? entity.commands[verb] : undefined;
  if (!command) return refuseUnknown(`${name} ${verb}`, rest, `keylight ${name} --help`);
  try {
    const invocation = parseInvocation(`${name} ${verb}`, command, rest);
    if (invocation === "help") return printHelp(commandHelp(name, verb, command));
    return await command.run(invocation);
  } catch (err) {
    if (err instanceof TaskError || err instanceof ConfigError) return reportFailure(err.message);
    throw err;
  }
}

function reportFailure(message: string, help?: string): number {
  console.error(`keylight: ${message}${help ? `\n${nextLine(help)}` : ""}`);
  return 1;
}

function printHelp(lines: string[]): number {
  console.log(lines.join("\n"));
  return 0;
}

function refuseOptionFirst(option: string, command: string, help: string): number {
  return reportFailure(`options go after the command: ${command} ${option}`, help);
}

/** A removed spelling points at its replacement with the same arguments; anything else at the narrowest help. */
function refuseUnknown(spelled: string, rest: string[], help: string): number {
  const replacement = Object.hasOwn(RENAMED, spelled) ? RENAMED[spelled] : undefined;
  if (!replacement) return reportFailure(`unknown command "keylight ${spelled}".`, help);
  const [entity, verb] = replacement.split(" ") as [string, string];
  const args = joinDashValues(rest, ENTITIES[entity]!.commands[verb]!);
  return reportFailure(
    `"keylight ${spelled}" is now "keylight ${replacement}".`,
    `keylight ${replacement}${args.length ? ` ${shellQuote(args)}` : ""}`,
  );
}

/** Writes `--name -value`, which the removed spellings accepted, as the `--name=-value` the parser requires. */
function joinDashValues(args: string[], command: Command): string[] {
  const declared: Record<string, Option> = { ...SHARED_OPTIONS, ...command.options };
  const joined: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];
    const name = arg.startsWith("--") ? arg.slice(2) : "";
    if (Object.hasOwn(declared, name) && declared[name]!.value && next?.startsWith("-")) {
      joined.push(`${arg}=${next}`);
      i++;
    } else joined.push(arg);
  }
  return joined;
}

function parseInvocation(path: string, command: Command, args: string[]): Invocation | "help" {
  const declared = { ...SHARED_OPTIONS, ...command.options };
  const options: ParseArgsOptionsConfig = { help: { type: "boolean", short: "h" } };
  for (const [name, option] of Object.entries(declared)) options[name] = { type: option.value ? "string" : "boolean" };
  const { values, positionals } = parse(args, options, path);
  if (values.help) return "help";
  if (positionals.length && !command.args) {
    throw new TaskError(
      `keylight ${path} takes no arguments, and was given ${positionals.map((arg) => `"${arg}"`).join(" ")}.\n` +
        nextLine(`keylight ${path} --help`),
    );
  }
  const value = (name: string) => (typeof values[name] === "string" ? values[name] : undefined);
  let config: Config | undefined;
  return {
    positionals,
    task: value("task") ?? (process.env.KEYLIGHT_TASK || undefined),
    value,
    has: (name) => values[name] === true,
    get config() {
      config ??= loadConfig({
        root: value("root"),
        port: value("port"),
        "public-url": value("public-url"),
        config: value("config"),
      });
      return config;
    },
  };
}

function parse(args: string[], options: ParseArgsOptionsConfig, path: string) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (err) {
    throw new TaskError(`${parseFailure(err as Error & { code?: string })}\n${nextLine(`keylight ${path} --help`)}`);
  }
}

/** The parser's failure in keylight's words. Its error code alone does not tell a missing value from an unwanted one. */
function parseFailure(err: Error & { code?: string }): string {
  // Quoted as typed, as "-h, --help" when declared with a short form, or without its dash inside a group such as -hx.
  const quoted = /'([^']+)'/.exec(err.message)?.[1]?.split(", ").at(-1)?.split(" ")[0];
  const option = quoted ? (quoted.startsWith("-") ? quoted : `-${quoted}`) : "an option";
  if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") return `unknown option "${option}".`;
  if (err.message.includes("does not take an argument")) return `${option} takes no value.`;
  if (err.message.includes("ambiguous")) {
    return `${option} needs a value. Write a value that starts with a dash as ${option}=VALUE.`;
  }
  return `${option} needs a value.`;
}

function optionUsage(name: string, option: Option): string {
  return `--${name}${option.value ? ` ${option.value}` : ""}`;
}

function columns(rows: [string, string][], gap = 2): string[] {
  const width = Math.max(...rows.map(([first]) => first.length)) + gap;
  return rows.map(([first, second]) => `${first.padEnd(width)}${second}`);
}

function optionRows(options: Record<string, Option>): [string, string][] {
  return Object.entries(options).map(([name, option]) => [`  ${optionUsage(name, option)}`, option.about]);
}

function topHelp(): string[] {
  return [
    ...columns(
      Object.entries(ENTITIES).map(([name, entity]) => [`keylight ${name}`, Object.keys(entity.commands).join(" · ")]),
      3,
    ),
    "",
    "keylight <entity> --help   that entity's commands and their options",
    "",
    "Options of every command:",
    ...columns(optionRows(SHARED_OPTIONS)),
  ];
}

const usageOf = (entity: string, verb: string, command: Command) =>
  `keylight ${entity} ${verb}${command.args ? ` ${command.args}` : ""}`;

function entityHelp(name: string, entity: Entity): string[] {
  const entries = Object.entries(entity.commands);
  const usages = columns(
    entries.map(([verb, command]) => [usageOf(name, verb, command), command.summary]),
    3,
  );
  const lines = entries.flatMap(([, command], i) => {
    const options = Object.entries(command.options ?? {}).map(([option, o]) => `[${optionUsage(option, o)}]`);
    return options.length ? [usages[i]!, `       ${options.join(" ")}`] : [usages[i]!];
  });
  return [
    ...lines,
    "",
    `keylight ${name} <command> --help   that command's options in full`,
    ...(entity.note ? [entity.note] : []),
  ];
}

function commandHelp(entity: string, verb: string, command: Command): string[] {
  const shared = Object.keys(SHARED_OPTIONS).map((name) => `--${name}`);
  return [
    `${usageOf(entity, verb, command)}   ${command.summary}`,
    ...(command.options ? columns(optionRows(command.options)) : []),
    ...(command.details ?? []),
    `Options of every command: ${shared.join(" ")}   (keylight --help)`,
  ];
}
