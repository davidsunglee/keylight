// A task's documents live in the artifact root, outside any repository:
//
//   <root>/<repo>/<task>/
//
// and each checkout working on the task reaches them through one task link:
//
//   <checkout>/.artifacts/tasks/<task>  ->  <root>/<repo>/<task>
//
// The link is ignored through the repository's info/exclude, so nothing about
// it is ever committed.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { builtInKind, nextDocumentName } from "../core/documents";
import type { Config } from "./config";
import { nextLine } from "./say";

export const LINK_DIR = join(".artifacts", "tasks");
const EXCLUDE_LINE = "/.artifacts/";
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;

export const TASK_USAGE = [
  "keylight task                      show the task linked to this checkout and its files",
  "keylight task new <task>           create the task folder (or reuse it) and link it here",
  "keylight task list                 tasks stored for this repository",
  "keylight task next <kind> <slug>   path for the next numbered document, e.g. next tdd retry-policy",
  "",
  "A shared checkout can have several tasks linked. Name the one you mean with",
  "--task <task> (or KEYLIGHT_TASK) on `keylight task` and `keylight task next`.",
].join("\n");

export class TaskError extends Error {}

export function git(args: string[], cwd?: string): string | null {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "ignore", cwd });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

export interface Repo {
  checkout: string;
  /** Name shared by every checkout of the repository. */
  name: string;
}

export function currentRepo(dir?: string): Repo {
  const checkout = git(["rev-parse", "--show-toplevel"], dir);
  if (!checkout) throw new TaskError("not inside a git repository");
  // Worktrees share one common git directory; its parent names the repository.
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir);
  const name = common && basename(common) === ".git" ? basename(dirname(common)) : basename(checkout);
  return { checkout, name };
}

/** Tasks linked into this checkout: one in a task worktree, possibly several in a shared checkout. */
export function linkedTasks(repo: Repo): string[] {
  const dir = join(repo.checkout, LINK_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && existsSync(join(dir, name)))
    .sort();
}

export function currentTask(repo: Repo, named: string | undefined): string {
  const linked = linkedTasks(repo);
  if (named) {
    if (linked.includes(named)) return named;
    throw new TaskError(`task "${named}" is not linked to this checkout.\n${nextLine(`keylight task new ${named}`)}`);
  }
  if (linked.length === 1) return linked[0]!;
  if (linked.length === 0) {
    throw new TaskError(
      `no task is linked to this checkout. \`keylight task list\` shows the ones stored for ${repo.name}.\n` +
        nextLine("keylight task new <task>"),
    );
  }
  throw new TaskError(
    `several tasks are linked to this checkout:\n${linked.map((name) => `  ${name}`).join("\n")}\n` +
      nextLine("repeat the command with --task <task>"),
  );
}

/** Path as the caller should use it: relative to where they are standing. */
function show(path: string): string {
  return relative(process.cwd(), path) || ".";
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function printTask(repo: Repo, config: Config, task: string) {
  const link = join(repo.checkout, LINK_DIR, task);
  const files = listFiles(link);
  console.log(`task   ${task}`);
  console.log(`link   ${show(link)}`);
  console.log(`folder ${join(config.root, repo.name, task)}`);
  console.log(files.length ? `files\n${files.map((f) => `  ${f}`).join("\n")}` : "files  (none yet)");
}

function ensureExcluded(repo: Repo) {
  const path = git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], repo.checkout);
  if (!path) return;
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (current.split("\n").some((line) => line.trim() === EXCLUDE_LINE)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${EXCLUDE_LINE}\n`);
}

export function taskFolder(repo: Repo, config: Config, task: string): string {
  return join(config.root, repo.name, task);
}

function slugProblem(task: string): string | null {
  return SLUG.test(task) ? null : `"${task}" is not a valid task name: use lowercase letters, digits and dashes`;
}

/** `description` is the text for a new task.md; an existing one is kept. */
export function ensureTask(
  repo: Repo,
  config: Config,
  task: string,
  description?: string,
): { folder: string; isNew: boolean } {
  const problem = slugProblem(task);
  if (problem) throw new TaskError(problem);
  const folder = taskFolder(repo, config, task);
  const isNew = !existsSync(folder);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "task.md");
  if (!existsSync(file)) {
    const created = new Date().toISOString().slice(0, 10);
    writeFileSync(
      file,
      description ??
        `---\ntask: ${task}\nrepo: ${repo.name}\ncreated: ${created}\n---\n\n# ${task}\n\n` +
          `[What this task is: a link to the ticket, or a few sentences describing the work.]\n`,
    );
  }

  const link = join(repo.checkout, LINK_DIR, task);
  if (!existsSync(link)) {
    // A dangling link left behind (the folder moved) is not replaced silently.
    if (lstatSync(link, { throwIfNoEntry: false }))
      throw new TaskError(
        `${show(link)} exists but points nowhere. Remove it, then run the command again.\n${nextLine(`rm ${show(link)}`)}`,
      );
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(folder, link, "dir");
  }
  ensureExcluded(repo);
  return { folder, isNew };
}

function newTask(repo: Repo, config: Config, task: string | undefined) {
  if (!task) throw new TaskError("usage: keylight task new <task>   e.g. cor-310-page-offset");
  const { isNew } = ensureTask(repo, config, task);
  console.log(isNew ? `Created task ${task}.` : `Linked existing task ${task}.`);
  printTask(repo, config, task);
}

function listTasks(repo: Repo, config: Config) {
  const dir = join(config.root, repo.name);
  const linked = new Set(linkedTasks(repo));
  const tasks = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => ({ name: entry.name, mtime: statSync(join(dir, entry.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
    : [];
  if (!tasks.length) return console.log(`No tasks stored for ${repo.name} under ${config.root}.`);
  for (const task of tasks) {
    const day = new Date(task.mtime).toISOString().slice(0, 10);
    console.log(`${day}  ${task.name}${linked.has(task.name) ? "  (linked here)" : ""}`);
  }
}

function nextDocument(repo: Repo, named: string | undefined, kind: string | undefined, slug: string | undefined) {
  if (!kind || !slug || !SLUG.test(kind) || !SLUG.test(slug)) {
    throw new TaskError("usage: keylight task next <kind> <slug>   e.g. keylight task next tdd retry-policy");
  }
  const link = join(repo.checkout, LINK_DIR, currentTask(repo, named));
  const inner = builtInKind(kind)?.folder?.name;
  const dir = inner ? join(link, inner) : link;
  // Created now, so a program handed the path can write the file without making its folder.
  mkdirSync(dir, { recursive: true });
  console.log(show(join(dir, nextDocumentName(readdirSync(dir), kind, slug))));
}

/** `args` are the positional arguments after `task`; `named` is --task or KEYLIGHT_TASK. Failures are thrown as TaskError. */
export function taskCommand(args: string[], config: Config, named: string | undefined): number {
  const [sub, ...rest] = args;
  const repo = currentRepo();
  if (!sub || sub === "show") printTask(repo, config, currentTask(repo, named));
  else if (sub === "new") newTask(repo, config, rest[0]);
  else if (sub === "list") listTasks(repo, config);
  else if (sub === "next") nextDocument(repo, named, rest[0], rest[1]);
  else throw new TaskError(`unknown subcommand "${sub}".\n${TASK_USAGE}`);
  return 0;
}
