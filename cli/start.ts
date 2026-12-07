// Seeding a task: from a Linear ticket, or from a description in plain words.
//
// A ticket is fetched by code. A description gets one small model call to
// propose a title and a task name; pass --name to skip it.

import { TaskError } from "./errors";
import { namingCommand } from "./harness";
import { fetchTicket, type LinearIssue } from "./linear";
import { ask, nextLine } from "./say";

export interface Seed {
  /** Task name: the folder, the branch and the worktree are named after it. */
  task: string;
  title: string;
  body: string;
  ticket?: string;
  url?: string;
}

const TICKET = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const LINEAR_URL = /linear\.app\/[^/]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/;

function taskSlug(text: string, words = 6): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, words)
    .join("-")
    .slice(0, 48)
    .replace(/-+$/, "");
}

function ticketId(input: string): string | null {
  const text = input.trim();
  if (TICKET.test(text)) return text.toUpperCase();
  return LINEAR_URL.exec(text)?.[1]?.toUpperCase() ?? null;
}

function seedFromIssue(issue: LinearIssue, name?: string): Seed {
  const comments = issue.comments.nodes
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((c) => `**${c.user?.name ?? "Someone"}, ${c.createdAt.slice(0, 10)}**\n\n${c.body.trim()}`);
  return {
    task: name ?? `${issue.identifier.toLowerCase()}-${taskSlug(issue.title)}`.replace(/-+$/, ""),
    title: `${issue.identifier}: ${issue.title}`,
    body: [
      issue.description?.trim() || "(The ticket has no description.)",
      ...(comments.length ? ["## Comments", ...comments] : []),
    ].join("\n\n"),
    ticket: issue.identifier,
    url: issue.url,
  };
}

/** One small model call: a title and a task name for a description. Falls back to the first words. */
function proposeName(description: string): { title: string; task: string } {
  const firstLine = description.split("\n")[0]!.trim();
  const fallback = { title: firstLine.slice(0, 80), task: taskSlug(description) };
  const prompt =
    `Name this piece of software work. Reply with one line of JSON and nothing else: ` +
    `{"title": "<up to 8 words, sentence case>", "slug": "<2 to 5 lowercase words joined by dashes>"}\n\n${description}`;
  try {
    const result = Bun.spawnSync(namingCommand(prompt), {
      // Bun would otherwise start the child with the environment this process began with.
      env: process.env,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 60_000,
    });
    const parsed = JSON.parse(/\{[^{}]*\}/.exec(result.stdout.toString())?.[0] ?? "") as {
      title?: string;
      slug?: string;
    };
    const task = taskSlug(parsed.slug ?? "");
    return task && parsed.title ? { title: parsed.title, task } : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The task `input` seeds for `keylight task <command>`. At a terminal, start
 * offers the proposed name for a description; seed never asks.
 */
export async function seed(
  input: string,
  name: string | undefined,
  command: "start" | "seed" = "start",
): Promise<Seed> {
  const id = ticketId(input);
  if (id) return seedFromIssue(await fetchTicket(id), name);
  const description = input.trim();
  if (!description)
    throw new TaskError(
      `keylight task ${command} needs a ticket or a description.\n${nextLine(`keylight task ${command} --help`)}`,
    );
  if (name) return { task: name, title: description.split("\n")[0]!.slice(0, 80), body: description };
  const proposed = proposeName(description);
  let task = proposed.task;
  if (command === "start" && process.stdin.isTTY) {
    const answer = ask("Task name?", [["Enter", task]], "another");
    if (answer) task = answer;
  }
  return { task, title: proposed.title, body: description };
}

export function taskDescription(seed: Seed, repo: string): string {
  const created = new Date().toISOString().slice(0, 10);
  const front = [`task: ${seed.task}`, `repo: ${repo}`, `created: ${created}`];
  if (seed.ticket) front.push(`ticket: ${seed.ticket}`);
  if (seed.url) front.push(`url: ${seed.url}`);
  const link = seed.url ? `Ticket: [${seed.ticket}](${seed.url})\n\n` : "";
  return `---\n${front.join("\n")}\n---\n\n# ${seed.title}\n\n${link}${seed.body}\n`;
}
