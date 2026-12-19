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
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { builtInKind, nextDocumentName } from "../core/documents";
import type { Config } from "./config";
import { TaskError } from "./errors";
import { nextLine, shellQuote } from "./say";

export const LINK_DIR = join(".artifacts", "tasks");
const EXCLUDE_LINE = "/.artifacts/";
const SLUG = /^[a-z0-9][a-z0-9._-]*$/;

export function git(args: string[], cwd?: string): string | null {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "ignore", cwd });
  return result.exitCode === 0 ? result.stdout.toString().trim() : null;
}

export interface Repo {
  checkout: string;
  /** Name shared by every checkout of the repository. */
  name: string;
}

export function checkoutRoot(dir?: string): string | null {
  return git(["rev-parse", "--show-toplevel"], dir);
}

export function currentRepo(dir?: string): Repo {
  const checkout = checkoutRoot(dir);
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

export function currentTask(repo: Repo, named: string | undefined, linked = linkedTasks(repo)): string {
  if (named) {
    if (linked.includes(named)) return named;
    throw new TaskError(`task "${named}" is not linked to this checkout.\n${nextLine(`keylight task link ${named}`)}`);
  }
  if (linked.length === 1) return linked[0]!;
  if (linked.length === 0) {
    throw new TaskError(
      `no task is linked to this checkout. \`keylight task list\` shows the ones stored for ${repo.name}.\n` +
        nextLine("keylight task link <task>"),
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

/**
 * The named task with its files. With several linked and none named, each
 * linked task and its folder: only this command lists them rather than refuse,
 * since it reads and never writes.
 */
export function showTask(repo: Repo, named: string | undefined) {
  const linked = linkedTasks(repo);
  if (named || linked.length < 2) return printTask(repo, currentTask(repo, named, linked));
  console.log("several tasks are linked to this checkout; name one with --task <task>");
  for (const task of linked) {
    const link = join(repo.checkout, LINK_DIR, task);
    console.log(`\ntask   ${task}\nlink   ${show(link)}\nfolder ${readlinkSync(link)}`);
  }
}

function printTask(repo: Repo, task: string) {
  const link = join(repo.checkout, LINK_DIR, task);
  const files = listFiles(link);
  console.log(`task   ${task}`);
  console.log(`link   ${show(link)}`);
  console.log(`folder ${readlinkSync(link)}`);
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

export function checkTaskName(task: string) {
  const problem = slugProblem(task);
  if (problem) throw new TaskError(problem);
}

/** The folder of a task stored for the repository; refused when there is none. */
export function storedTaskFolder(repo: Repo, config: Config, task: string): string {
  const folder = taskFolder(repo, config, task);
  if (slugProblem(task) || !existsSync(folder)) {
    throw new TaskError(`no task named "${task}" is stored for ${repo.name}.\n${nextLine("keylight task list")}`);
  }
  return folder;
}

/** Refuses a link to the task that leads anywhere but its folder under this artifact root. Writes nothing. */
export function checkTaskLink(repo: Repo, config: Config, task: string): { folder: string; link: string } {
  const folder = taskFolder(repo, config, task);
  const link = join(repo.checkout, LINK_DIR, task);
  if (!existsSync(link)) {
    // A dangling link left behind (the folder moved) is not replaced silently; one to the folder still to be created is kept.
    if (lstatSync(link, { throwIfNoEntry: false }) && resolve(dirname(link), readlinkSync(link)) !== folder)
      throw new TaskError(
        `${show(link)} exists but points nowhere. Remove it, then run the command again.\n${nextLine(shellQuote(["rm", show(link)]))}`,
      );
  } else if (!(existsSync(folder) && realpathSync(link) === realpathSync(folder)))
    throw new TaskError(
      `${show(link)} links to ${readlinkSync(link)}, not to ${folder} under this artifact root. ` +
        `Use the root it links into, or remove the link and run the command again.\n${nextLine(shellQuote(["rm", show(link)]))}`,
    );
  return { folder, link };
}

/** `description` is the text for a new task.md; an existing one is kept. */
export function ensureTask(
  repo: Repo,
  config: Config,
  task: string,
  description?: string,
): { folder: string; isNew: boolean } {
  checkTaskName(task);
  const { folder, link } = checkTaskLink(repo, config, task);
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

  if (!existsSync(link)) {
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(folder, link, "dir");
  }
  ensureExcluded(repo);
  return { folder, isNew };
}

export function linkTask(repo: Repo, config: Config, task: string | undefined) {
  if (!task) throw new TaskError(`keylight task link needs a task name.\n${nextLine("keylight task link --help")}`);
  const { isNew } = ensureTask(repo, config, task);
  console.log(isNew ? `Created task ${task}.` : `Linked existing task ${task}.`);
  printTask(repo, task);
}

export interface StoredTask {
  task: string;
  folder: string;
  /** When its task folder last changed. */
  changed: Date;
  linked: boolean;
}

/** The tasks stored for the repository, the most recently changed first. */
export function storedTasks(repo: Repo, config: Config): StoredTask[] {
  const dir = join(config.root, repo.name);
  if (!existsSync(dir)) return [];
  const linked = linkedTasks(repo);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => {
      const folder = join(dir, entry.name);
      return { task: entry.name, folder, changed: statSync(folder).mtime, linked: linked.includes(entry.name) };
    })
    .sort((a, b) => b.changed.getTime() - a.changed.getTime());
}

export function nextDocument(
  repo: Repo,
  named: string | undefined,
  kind: string | undefined,
  slug: string | undefined,
) {
  if (!kind || !slug || !SLUG.test(kind) || !SLUG.test(slug)) {
    throw new TaskError(
      `keylight task next needs a kind and a slug in lowercase, such as tdd retry-policy.\n${nextLine("keylight task next --help")}`,
    );
  }
  const link = join(repo.checkout, LINK_DIR, currentTask(repo, named));
  const inner = builtInKind(kind)?.folder?.name;
  const dir = inner ? join(link, inner) : link;
  // Created now, so a program handed the path can write the file without making its folder.
  mkdirSync(dir, { recursive: true });
  console.log(show(join(dir, nextDocumentName(readdirSync(dir), kind, slug))));
}

export function locateTask(config: Config, named: string | undefined) {
  const repo = currentRepo();
  const task = currentTask(repo, named);
  return { task, folder: taskFolder(repo, config, task) };
}
