// Fixtures for the CLI's tests. Each changes process state (working
// directory, environment, terminal, output) and undoes it when disposed, so a
// test holds one with `using` and the next test starts clean.

import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import type { Subprocess } from "bun";
import { PING_PATH, type Ping } from "../../viewer/server";
import { runCommand } from "../commands";
import { logObservation } from "../step-progress";
import { eventReader } from "../step-progress/log";
import { ensureTask } from "../task";
import type { Act, Launch, Run } from "./fakes/harness";
import type { ReviewAct, ReviewerLaunch } from "./fakes/reviewer";
import type { QueryAct, Split, SplitAct } from "./fakes/rex";
import { home as homeDir, removeAfterRun, terminal } from "./preload";

export const ENTRY = join(import.meta.dir, "..", "keylight.ts");

/** A step's event log, read through the module's own reader: the log has one parser. */
export { eventReader };
/** Logs an observation through the module's entrance, as a hook or the runner does. */
export const appendEvent = logObservation;

/** The settings flag of an unsupervised Claude Code session: the task folder granted, the question tool denied. */
export const claudeSessionSettings = (folder: string) => [
  "--settings",
  JSON.stringify({ permissions: { additionalDirectories: [folder], deny: ["AskUserQuestion"] } }),
];
/** Recorded Claude Code transcripts, sanitized. */
export const FIXTURES = join(import.meta.dir, "fixtures");

export interface Output {
  code: number;
  stdout: string;
  stderr: string;
}

function makeTempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "keylight-test-")));
}

/** An empty directory, removed with everything in it when disposed. */
export function tempDir(): Disposable & { path: string } {
  const path = makeTempDir();
  return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
}

/** Sets or removes environment variables until disposed. */
export function scopedEnv(vars: Record<string, string | undefined>): Disposable {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(vars);
  return { [Symbol.dispose]: () => apply(saved) };
}

/** A git command for building fixtures, reading no git settings or overrides from the developer's environment. */
export function git(cwd: string, ...args: string[]): string {
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && key !== "XDG_CONFIG_HOME");
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...Object.fromEntries(inherited), HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

let template: string | undefined;

export function emptyCommit(dir: string, message: string) {
  git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", message);
}

/** A repository with one empty commit, built once and copied for each fixture, because git is slow to start. */
function copyRepository(to: string) {
  if (!template) {
    const dir = makeTempDir();
    removeAfterRun.push(dir);
    git(dir, "init", "-q", "-b", "main");
    emptyCommit(dir, "init");
    template = dir;
  }
  cpSync(template, to, { recursive: true });
}

/**
 * A structure outline in `folder` whose phases are all marked done, each
 * deciding against a review unless `reviewed` lists its number, so an
 * outline implementation's evidence turns on the reviews it started.
 */
export function finishedOutline(folder: string, phases = 1, reviewed: number[] = []) {
  const phase = (n: number) =>
    `## ✅ Phase ${n}: Part ${n}\n\n#### Review\n\n${reviewed.includes(n) ? "Yes. It changes behavior." : "No. It only moves code."}\n`;
  const body = Array.from({ length: phases }, (_, at) => phase(at + 1)).join("\n");
  writeFileSync(join(folder, "04-structure-outline-demo.md"), `# Outline\n\n${body}`);
}

export interface StandInViewer extends Disposable {
  port: number;
  /** A sleeping child the viewer reports as its own, so `keylight viewer stop` has a process to end. */
  process: Subprocess;
}

/** Answers the ping as a keylight viewer serving `root`, so no test starts a real one by accident. */
export function standInViewer(root: string): StandInViewer {
  const sleeper = Bun.spawn(["sleep", "600"], { stdio: ["ignore", "ignore", "ignore"] });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === PING_PATH
        ? Response.json({ app: "keylight-viewer", root, pid: sleeper.pid } satisfies Ping)
        : new Response("Not found", { status: 404 }),
  });
  return {
    port: server.port ?? 0,
    process: sleeper,
    [Symbol.dispose]: () => {
      server.stop(true);
      sleeper.kill();
    },
  };
}

export interface TempRepo extends Disposable {
  /** The repository's checkout, and the working directory while the fixture lives. */
  checkout: string;
  name: string;
  root: string;
  configDir: string;
  viewer: StandInViewer;
  /** A scratch directory beside the repository, for anything a test needs outside it. */
  outside: string;
  /** The home directory while the fixture lives. */
  home: string;
  folder(task: string): string;
}

/**
 * A repository with one empty commit, its own artifact root, config and home
 * directories, and a stand-in viewer on KEYLIGHT_PORT. `tasks` are created and
 * linked as `keylight task link` would.
 */
export function tempRepo(options: { tasks?: string[] } = {}): TempRepo {
  const base = makeTempDir();
  const name = "demo-repo";
  const checkout = join(base, name);
  const root = join(base, "artifacts");
  const configDir = join(base, "config");
  const outside = join(base, "outside");
  const home = join(base, "home");
  for (const dir of [root, configDir, outside, home]) mkdirSync(dir, { recursive: true });
  copyRepository(checkout);
  const viewer = standInViewer(root);
  const env = scopedEnv({
    KEYLIGHT_ROOT: root,
    KEYLIGHT_CONFIG: configDir,
    KEYLIGHT_PORT: String(viewer.port),
    KEYLIGHT_PUBLIC_URL: undefined,
    KEYLIGHT_TASK: undefined,
    KEYLIGHT_TASK_FOLDER: undefined,
    KEYLIGHT_STEP: undefined,
    KEYLIGHT_TASK_WORKTREE: undefined,
    KEYLIGHT_BASE_COMMIT: undefined,
    XDG_CONFIG_HOME: undefined,
    LINEAR_API_KEY: undefined,
  });
  const cwd = process.cwd();
  process.chdir(checkout);
  const savedHome = homeDir.path;
  homeDir.path = home;
  const fixture: TempRepo = {
    checkout,
    name,
    root,
    configDir,
    viewer,
    outside,
    home,
    folder: (task) => join(root, name, task),
    [Symbol.dispose]: () => {
      process.chdir(cwd);
      homeDir.path = savedHome;
      env[Symbol.dispose]();
      viewer[Symbol.dispose]();
      rmSync(base, { recursive: true, force: true });
    },
  };
  try {
    const config = { root, port: viewer.port, publicUrl: null, configDir };
    for (const task of options.tasks ?? []) ensureTask({ checkout, name }, config, task);
  } catch (err) {
    fixture[Symbol.dispose]();
    throw err;
  }
  return fixture;
}

export interface FakeHarness extends Disposable {
  /** Where an interactive Codex session is filed (CODEX_HOME). */
  codexHome: string;
  /** What the fakes do for each step, one Act per launch in order. Replaces the plan's unused acts. */
  plan(acts: Record<string, Act[]>): void;
  /** Every launch so far, oldest first. */
  launches(): Launch[];
  /** What `<command> --help` prints, for a command such as "claude" or "codex exec". */
  help(command: string, text: string): void;
  /** Lets a session waiting on the cue go on. */
  cue(name: string): void;
  /** Every command a session ran, oldest first. */
  runs(): Run[];
  /** What each headless reviewer answers, one ReviewAct per launch of its program. */
  review(acts: { claude?: ReviewAct[]; codex?: ReviewAct[] }): void;
  /** Every headless reviewer launch so far, oldest first; the step's own launches are in `launches`. */
  reviewerLaunches(): ReviewerLaunch[];
}

function readLines<T>(file: string): T[] {
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    : [];
}

/** Puts fake `claude` and `codex` executables first on PATH until disposed. See fakes/harness.ts. */
export function fakeHarness(): FakeHarness {
  const dir = makeTempDir();
  const codexHome = join(dir, "codex");
  const env = scopedEnv({
    PATH: `${join(import.meta.dir, "fakes")}:${process.env.PATH}`,
    FAKE_HARNESS_DIR: dir,
    CODEX_HOME: codexHome,
    CLAUDE_CODE_SUBAGENT_MODEL: undefined,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: undefined,
    CLAUDE_CODE_SUBAGENT_EFFORT: undefined,
  });
  return {
    codexHome,
    plan: (acts) => writeFileSync(join(dir, "plan.json"), JSON.stringify(acts)),
    launches: () => readLines<Launch>(join(dir, "launches.jsonl")),
    help: (command, text) => {
      mkdirSync(join(dir, "help"), { recursive: true });
      writeFileSync(join(dir, "help", `${command}.txt`), text);
    },
    cue: (name) => {
      mkdirSync(join(dir, "cues"), { recursive: true });
      writeFileSync(join(dir, "cues", name), "");
    },
    runs: () => readLines<Run>(join(dir, "runs.jsonl")),
    review: (acts) => {
      mkdirSync(join(dir, "reviewer"), { recursive: true });
      writeFileSync(join(dir, "reviewer", "plan.json"), JSON.stringify(acts));
    },
    reviewerLaunches: () => readLines<ReviewerLaunch>(join(dir, "reviewer", "launches.jsonl")),
    [Symbol.dispose]: () => {
      env[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface FakeRex extends Disposable {
  /** What the fake does for each split, and for each liveness query, in order. */
  plan(acts: SplitAct[], queries?: QueryAct[]): void;
  /** Every split so far, oldest first. */
  splits(): Split[];
  /** Whether the pane's command still runs. */
  alive(pane: string): boolean;
  /** What the pane's terminal showed. */
  screen(pane: string): string;
  /** The program status reports written to the pane's terminal, oldest first, with their text decoded. */
  statuses(pane: string): Record<string, string>[];
  programStatus(pane: string, ...records: Record<string, string>[]): void;
  /** Ends the pane and everything running in it, as closing it in Rex would. */
  close(pane: string): void;
  /** A live pane running nothing keylight started, such as a supervisor's; `close` ends it. */
  standIn(): string;
  /** Makes every rex command fail as with the server unreachable, or reachable again. */
  down(unreachable: boolean): void;
}

/**
 * Puts a fake `rex` first on PATH until disposed, and ends every pane it
 * opened when disposed. A pane's command runs detached with a terminal of its
 * own, in the environment of whoever split it, under the fixture's home
 * directory. See fakes/rex.ts.
 */
export function fakeRex(home: string): FakeRex {
  const dir = makeTempDir();
  const env = scopedEnv({
    PATH: `${join(import.meta.dir, "fakes")}:${process.env.PATH}`,
    FAKE_REX_DIR: dir,
    HOME: home,
  });
  const paneFile = (pane: string, ext: string) => join(dir, "panes", `${pane.replace("block:fake-", "")}.${ext}`);
  let standIns = 0;
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return {
    plan: (acts, queries = []) =>
      writeFileSync(join(dir, "plan.json"), JSON.stringify({ split: acts, query: queries })),
    splits: () => readLines<Split>(join(dir, "splits.jsonl")),
    alive: (pane) =>
      existsSync(paneFile(pane, "pid")) && isRunning(Number(readFileSync(paneFile(pane, "pid"), "utf8"))),
    screen: (pane) =>
      existsSync(paneFile(pane, "log"))
        ? Bun.stripANSI(readFileSync(paneFile(pane, "log"), "utf8")).replaceAll("\r\n", "\n")
        : "",
    programStatus: (pane, ...records) => writeFileSync(paneFile(pane, "status"), JSON.stringify({ records })),
    statuses: (pane) =>
      existsSync(paneFile(pane, "log"))
        ? [...readFileSync(paneFile(pane, "log"), "utf8").matchAll(STATUS_REPORT)].map(([, body]) =>
            Object.fromEntries(
              body!.split(":").map((pair) => {
                const [key, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
                const text = key === "msg" || key === "title";
                return [key, text ? Buffer.from(value, "base64").toString() : value];
              }),
            ),
          )
        : [],
    close: (pane) => process.kill(Number(readFileSync(paneFile(pane, "pid"), "utf8")), "SIGTERM"),
    standIn: () => {
      const pane = `block:fake-standin-${++standIns}`;
      const sleeper = Bun.spawn(["sleep", "600"], { stdio: ["ignore", "ignore", "ignore"] });
      mkdirSync(join(dir, "panes"), { recursive: true });
      writeFileSync(paneFile(pane, "pid"), String(sleeper.pid));
      appendFileSync(join(dir, "hosts"), `${sleeper.pid}\n`);
      return pane;
    },
    down: (unreachable) =>
      unreachable ? writeFileSync(join(dir, "down"), "") : rmSync(join(dir, "down"), { force: true }),
    [Symbol.dispose]: () => {
      const hosts = existsSync(join(dir, "hosts")) ? readFileSync(join(dir, "hosts"), "utf8").trim().split("\n") : [];
      const running = hosts.filter(Boolean).map(Number).filter(isRunning);
      for (const pid of running) process.kill(pid, "SIGTERM");
      const until = Date.now() + 2000;
      while (running.some(isRunning) && Date.now() < until) Bun.sleepSync(10);
      env[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const [ESC, BEL] = ["\u001b", "\u0007"];
/** Rex's program status escape sequence, up to its terminator. */
const STATUS_REPORT = new RegExp(`${ESC}\\]7501;([^${ESC}${BEL}]*)`, "g");

/** Polls until `check` returns something other than undefined or false, and returns it; fails after `ms`. */
export async function eventually<T>(check: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const found = check();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

/** Every stream reports a terminal, and each question takes the next of `answers`. */
export function atTerminal(answers: (string | null)[] = []): Disposable & { questions: string[]; menus: string[][] } {
  const streams = [process.stdin, process.stdout, process.stderr];
  const saved = {
    isTTY: streams.map((stream) => stream.isTTY),
    answers: terminal.answers,
    questions: terminal.questions,
    menus: terminal.menus,
  };
  for (const stream of streams) Object.assign(stream, { isTTY: true });
  terminal.answers = [...answers];
  terminal.questions = [];
  terminal.menus = [];
  return {
    questions: terminal.questions,
    menus: terminal.menus,
    [Symbol.dispose]: () => {
      for (const [i, stream] of streams.entries()) Object.assign(stream, { isTTY: saved.isTTY[i] });
      terminal.answers = saved.answers;
      terminal.questions = saved.questions;
      terminal.menus = saved.menus;
    },
  };
}

/** Standard input holds `text` and then ends, as when a command is piped into. */
export function pipedStdin(text: string): Disposable {
  const saved = Bun.stdin;
  Object.assign(Bun, { stdin: new Blob([text]) });
  return { [Symbol.dispose]: () => Object.assign(Bun, { stdin: saved }) };
}

/** Runs `action` with console and stream output captured instead of printed. */
async function captured(action: () => number | Promise<number>): Promise<Output> {
  const out: string[] = [];
  const err: string[] = [];
  const saved = {
    log: console.log,
    info: console.info,
    error: console.error,
    warn: console.warn,
    stdout: process.stdout.write,
    stderr: process.stderr.write,
  };
  const into =
    (sink: string[]) =>
    (...args: unknown[]) => {
      sink.push(`${format(...args)}\n`);
    };
  const writeInto = (sink: string[]) => (chunk: string | Uint8Array) => {
    sink.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  };
  Object.assign(console, { log: into(out), info: into(out), error: into(err), warn: into(err) });
  Object.assign(process.stdout, { write: writeInto(out) });
  Object.assign(process.stderr, { write: writeInto(err) });
  try {
    const code = await action();
    return { code, stdout: out.join(""), stderr: err.join("") };
  } finally {
    Object.assign(console, { log: saved.log, info: saved.info, error: saved.error, warn: saved.warn });
    Object.assign(process.stdout, { write: saved.stdout });
    Object.assign(process.stderr, { write: saved.stderr });
  }
}

/** Runs the installed entry as a separate process, in this process's working directory and environment. */
export async function spawnKeylight(
  argv: string[],
  options: { env?: Record<string, string | undefined>; stdin?: string; signal?: AbortSignal } = {},
): Promise<Output> {
  // Passed explicitly: Bun gives a child the environment this process started
  // with, not process.env as a fixture has changed it since.
  const env = Object.entries({ ...process.env, ...options.env }).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  const child = Bun.spawn([process.execPath, ENTRY, ...argv], {
    cwd: process.cwd(),
    env: Object.fromEntries(env),
    stdin: new Blob([options.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
    signal: options.signal,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** `keylight <argv>`, run in this process so coverage sees it. */
export function keylight(...argv: string[]): Promise<Output> {
  return captured(() => runCommand(argv));
}
