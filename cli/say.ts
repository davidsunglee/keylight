// The shapes the CLI uses when it hands a decision back to the user:
//
//   Is the technical design complete?
//   (1) Yes, proceed to the structure outline
//   (2) Yes, stop for now
//   (3) Yes, send a note to the next session
//   (4) No
//   Choose 1-4 [1]:
//
//   Task name? [Enter] retry-policy · or type another:
//
//   tdd is left open.
//   Next:  keylight task run

import { closeSync, openSync, readSync } from "node:fs";

type Choice = [key: string, meaning: string];

/**
 * One typed line without its newline, or null when the input has ended.
 * Bun's prompt() cannot tell the two apart: it returns null for a bare Enter.
 */
function readLine(): string | null {
  // Opened afresh, the terminal always blocks; a child that shared standard input may have left it non-blocking.
  const fd = process.stdin.isTTY ? openSync("/dev/tty", "r") : 0;
  try {
    const bytes = Buffer.alloc(1024);
    let text = "";
    for (;;) {
      const count = readSync(fd, bytes, 0, bytes.length, null);
      if (count === 0) return text || null;
      text += bytes.toString("utf8", 0, count);
      const end = text.indexOf("\n");
      if (end !== -1) return text.slice(0, end);
    }
  } finally {
    if (fd !== 0) closeSync(fd);
  }
}

/** Returns the trimmed answer ("" for a bare Enter), or null when the input has ended. `orType` names what free text means. */
export function ask(question: string, choices: Choice[] = [], orType?: string): string | null {
  const listed = choices.map(([key, meaning]) => `[${key}] ${meaning}`);
  if (orType) listed.push(`or type ${orType}`);
  process.stdout.write(`${question}${listed.length ? ` ${listed.join(" · ")}` : ""}: `);
  return readLine()?.trim() ?? null;
}

/** A question with numbered answers, the first being the one a bare Enter picks. Returns what was typed, as `ask` does. */
export function choose(question: string, options: string[]): string | null {
  const lines = options.map((option, i) => `(${i + 1}) ${option}`);
  process.stdout.write(`${[question, ...lines].join("\n")}\nChoose 1-${options.length} [1]: `);
  return readLine()?.trim() ?? null;
}

export function nextLine(command: string): string {
  return `Next:  ${command}`;
}

export function shellQuote(argv: string[]): string {
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`)).join(" ");
}

export function stepOpenCommand(task: string): string {
  return shellQuote(["keylight", "step", "open", "--task", task]);
}

export function stepAnswerCommand(task: string, answer = "<done | done-stop | open>"): string {
  return `${shellQuote(["keylight", "step", "answer", "--task", task])} ${answer}`;
}

export function stepReleaseCommand(task: string, name: string): string {
  return shellQuote(["keylight", "step", "release", "--task", task, ...(name.startsWith("-") ? ["--"] : []), name]);
}

export function stepReopenCommand(task: string, name: string) {
  return shellQuote(["keylight", "step", "reopen", "--task", task, ...(name.startsWith("-") ? ["--"] : []), name]);
}
