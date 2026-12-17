// A native reviewer as fakes/reviewer.ts runs one when it is launched with a
// hook target: an interactive session in a pane that stays open between
// rounds. Each round starts from a line naming the round's instructions, or
// a reminder naming the findings file itself (its opening argument, then a
// line typed into the pane for Claude Code or a message queued under
// CODEX_HOME for Codex), takes the next act of its
// program's plan, and reports through the hook commands in its own argv, in
// each harness's form.
//
//   $FAKE_REVIEWER_DIR/launches.jsonl    one ReviewerLaunch per native launch, appended
//   $FAKE_REVIEWER_DIR/rounds.jsonl      one line per round a native reviewer took: its launch's argv index and line

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { answer, conversationFile, type ReviewAct } from "./review-answers";

function takeAct(dir: string, program: string): ReviewAct {
  const file = join(dir, "plan.json");
  const plan = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, ReviewAct[]>) : {};
  const act = plan[program]?.shift() ?? {};
  writeFileSync(file, JSON.stringify(plan));
  return act;
}

/** The hook command for each event, as the launch's argv gives them. */
function hookCommands(program: string, argv: string[]): Record<string, string> {
  if (program === "claude") {
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]!) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    return Object.fromEntries(
      Object.entries(settings.hooks).map(([event, [entry]]) => [event, entry!.hooks[0]!.command]),
    );
  }
  const commands: Record<string, string> = {};
  for (const [i, arg] of argv.entries()) {
    const match = arg === "-c" && /^hooks\.(\w+)=.*command=("(?:[^"\\]|\\.)*")/.exec(argv[i + 1] ?? "");
    if (match) commands[match[1]!] = JSON.parse(match[2]!);
  }
  return commands;
}

export async function runNative(program: string, argv: string[], dir: string) {
  const kept = Object.entries(process.env).filter(([key]) => /^(KEYLIGHT_|REX_|CLAUDE|CODEX_)/.test(key));
  appendFileSync(
    join(dir, "launches.jsonl"),
    `${JSON.stringify({ program, argv, cwd: process.cwd(), env: Object.fromEntries(kept) })}\n`,
  );
  const hooks = hookCommands(program, argv);
  const resumeAt = argv.indexOf(program === "claude" ? "--resume" : "resume");
  const resumed = resumeAt === -1 ? undefined : program === "claude" ? argv[resumeAt + 1] : argv.at(-2);
  if (resumed && !existsSync(conversationFile(program, resumed))) {
    console.error(`No conversation found with id ${resumed}`);
    process.exit(1);
  }
  const session = resumed ?? (program === "claude" ? argv[argv.indexOf("--session-id") + 1]! : crypto.randomUUID());
  const file = conversationFile(program, session);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, "{}\n");

  const fire = (event: string, payload: Record<string, unknown>) => {
    const command = hooks[event];
    if (!command) return;
    Bun.spawnSync(["sh", "-c", command], { stdin: Buffer.from(JSON.stringify({ session_id: session, ...payload })) });
  };
  const turnKey = program === "claude" ? "prompt_id" : "turn_id";
  const written = (path: string, agent?: string) =>
    program === "claude"
      ? { tool_name: "Write", tool_input: { file_path: path }, ...(agent && { agent_id: agent }) }
      : {
          tool_name: "apply_patch",
          tool_input: { command: `*** Begin Patch\n*** Add File: ${path}\n*** End Patch` },
          ...(agent && { agent_id: agent }),
        };

  const round = async (line: string) => {
    const act = takeAct(dir, program);
    appendFileSync(join(dir, "rounds.jsonl"), `${JSON.stringify({ program, session, line })}\n`);
    const file = /^Read (\S+) and follow it/.exec(line)?.[1];
    const instructions = file ? readFileSync(file, "utf8") : line;
    const target = /to (\S+findings-[\w-]+\.json),/.exec(instructions)![1]!;
    const turn = crypto.randomUUID();
    fire("UserPromptSubmit", { [turnKey]: turn, prompt: line });
    if (act.awaitCue) while (!existsSync(join(dir, "cues", act.awaitCue))) await Bun.sleep(20);
    if (act.child !== undefined) {
      writeFileSync(target, act.child);
      fire("PostToolUse", { [turnKey]: turn, ...written(target, "child-agent") });
    }
    if (!act.silent) {
      writeFileSync(target, answer(act));
      fire("PostToolUse", { [turnKey]: turn, ...written(target) });
    }
    if (act.overwrite !== undefined) writeFileSync(target, act.overwrite);
    if (act.interrupt) {
      fire("Interrupt", { [turnKey]: turn });
      return;
    }
    if (act.background) {
      fire("Stop", { [turnKey]: turn, background_tasks: [{ type: "subagent", id: "child-agent" }] });
      const later = crypto.randomUUID();
      fire("UserPromptSubmit", { [turnKey]: later, prompt: "<task-notification>" });
      fire("Stop", { [turnKey]: later, background_tasks: [] });
    } else fire("Stop", { [turnKey]: turn, background_tasks: [] });
    if (act.exit !== undefined) process.exit(act.exit);
  };

  await round(program === "claude" ? argv[0]! : argv.at(-1)!);
  if (program === "claude") {
    for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await round(line.trim());
    return;
  }
  const queue = join(process.env.CODEX_HOME as string, `queue-${session}`);
  let taken = 0;
  for (;;) {
    const lines = existsSync(queue) ? readFileSync(queue, "utf8").split("\n").filter(Boolean) : [];
    for (const line of lines.slice(taken)) await round(line);
    taken = lines.length;
    await Bun.sleep(50);
  }
}
