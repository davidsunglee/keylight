// Stands in for `rex` when the tests put cli/test/fakes first on PATH. A split
// is recorded, then its command runs detached in a pane: a host process that
// gives it a terminal and lives as long as it does. The pane is alive while
// its host is.
//
//   $FAKE_REX_DIR/splits.jsonl        one Split per line, appended
//   $FAKE_REX_DIR/plan.json           { split: SplitAct[], query: QueryAct[] }, one act taken per split
//                                     and one per liveness query
//   $FAKE_REX_DIR/panes/<n>.pid       the pane's host, removed when its command exits
//   $FAKE_REX_DIR/panes/<n>.log       what the pane's terminal showed
//   $FAKE_REX_DIR/panes/<n>.input     what `rex send` and `rex send-key` typed, passed on to the terminal
//   $FAKE_REX_DIR/closed              every pane `rex block close` closed, one per line
//   $FAKE_REX_DIR/hosts               every host started, one pid per line
//   $FAKE_REX_DIR/down                while present, every command fails as with the server unreachable

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface Split {
  anchor: string;
  side: string;
  focus: string;
  cwd: string;
  label: string;
  command: string[];
  pane?: string;
}

export interface SplitAct {
  /** Fail the split with this message, as Rex would on stderr. */
  fail?: string;
  /** Record the split and return a pane without running anything in it. */
  idle?: boolean;
  /** Return this long after the pane's command has started. */
  returnAfterMs?: number;
  /** Succeed with this on stdout in place of the reply naming the pane, opening none. */
  reply?: string;
}

export interface QueryAct {
  fail?: string;
  /** Run this shell command before answering, as something else happening while Rex is asked. */
  run?: string;
}

const dir = process.env.FAKE_REX_DIR;
if (!dir) throw new Error("fake rex: FAKE_REX_DIR is not set");
const panes = join(dir, "panes");
mkdirSync(panes, { recursive: true });

const paneId = (n: number) => `block:fake-${n}`;
const pidFile = (pane: string) => join(panes, `${pane.replace("block:fake-", "")}.pid`);

function option(args: string[], name: string): string {
  const index = args.indexOf(name);
  if (index !== -1) return args[index + 1] ?? "";
  return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
}

/** The next pane number, taken by creating its log file so two splits at once never share one. */
function newPane(): string {
  for (let n = 1; ; n++) {
    try {
      closeSync(openSync(join(panes, `${n}.log`), "wx"));
      return paneId(n);
    } catch {
      // Taken.
    }
  }
}

function takeAct<K extends "split" | "query">(kind: K): { split: SplitAct; query: QueryAct }[K] {
  const file = join(dir as string, "plan.json");
  const plan = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { split?: SplitAct[]; query?: QueryAct[] })
    : {};
  const act = plan[kind]?.shift();
  if (!act) return {};
  // A split and a liveness query can run at once: renaming keeps a concurrent reader from seeing a half-written plan.
  const next = `${file}.${process.pid}`;
  writeFileSync(next, JSON.stringify(plan));
  renameSync(next, file);
  return act;
}

function split(args: string[]) {
  const end = args.indexOf("--");
  const flags = args.slice(0, end);
  const command = args.slice(end + 1);
  const record: Split = {
    anchor: option(flags, "-b"),
    side: option(flags, "--split"),
    focus: option(flags, "--focus"),
    cwd: option(flags, "-c"),
    label: option(flags, "--label"),
    command,
  };
  const act = takeAct("split");
  if (act.fail) {
    appendFileSync(join(dir as string, "splits.jsonl"), `${JSON.stringify(record)}\n`);
    process.stderr.write(`Error: ${act.fail}\n`);
    process.exit(1);
  }
  if (act.reply !== undefined) {
    console.log(act.reply);
    return;
  }
  const pane = newPane();
  appendFileSync(join(dir as string, "splits.jsonl"), `${JSON.stringify({ ...record, pane })}\n`);
  if (!act.idle) {
    const host = Bun.spawn([process.execPath, import.meta.path, "__host", pane, ...command], {
      cwd: record.cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    });
    host.unref();
    writeFileSync(pidFile(pane), String(host.pid));
    appendFileSync(join(dir as string, "hosts"), `${host.pid}\n`);
  }
  if (act.returnAfterMs) Bun.sleepSync(act.returnAfterMs);
  console.log(JSON.stringify({ anchor_id: record.anchor, block_ids: [pane] }));
}

/** Runs the pane's command in a terminal until it exits, or until the test ends the pane. */
async function host(pane: string, command: string[]) {
  const log = join(panes, `${pane.replace("block:fake-", "")}.log`);
  const child = Bun.spawn(command, {
    env: { ...process.env, REX_BLOCK: pane },
    terminal: { cols: 120, rows: 40, data: (_terminal, data) => appendFileSync(log, data) },
  });
  const input = log.replace(/\.log$/, ".input");
  let typed = 0;
  const typing = setInterval(() => {
    if (!existsSync(input)) return;
    const text = readFileSync(input, "utf8");
    if (text.length > typed) child.terminal?.write(text.slice(typed));
    typed = text.length;
  }, 20);
  process.on("SIGTERM", () => {
    for (const group of [-child.pid, -process.pid]) {
      try {
        process.kill(group, "SIGKILL");
      } catch {
        // Already gone, or not a group of its own.
      }
    }
  });
  await child.exited;
  clearInterval(typing);
  rmSync(pidFile(pane), { force: true });
  process.exit(0);
}

function alive(pane: string): boolean {
  const file = pidFile(pane);
  if (!existsSync(file)) return false;
  try {
    process.kill(Number(readFileSync(file, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

const [command, ...args] = process.argv.slice(2);
if (command !== "__host" && existsSync(join(dir, "down"))) {
  process.stderr.write("Error: the Rex server is unreachable\n");
  process.exit(4);
}
// Rex looks for a named block only in the session REX_BLOCK or REX_SESSION names, and the fake's panes belong to none.
if (command !== "__host" && (process.env.REX_BLOCK || process.env.REX_SESSION)) {
  process.stderr.write(`Error: block target "${option(args, "-b")}" not found\n`);
  process.exit(3);
}
if (command === "split") split(args);
else if (command === "__host") await host(args[0] as string, args.slice(1));
else if (command === "block" && args[0] === "call" && args.at(-1) === "program_status") {
  const file = join(panes, `${option(args, "-b").replace("block:fake-", "")}.status`);
  console.log(existsSync(file) ? readFileSync(file, "utf8") : JSON.stringify({ records: [] }));
} else if (command === "block" && args[0] === "call" && args.at(-1) === "process") {
  const pane = option(args, "-b");
  const act = takeAct("query");
  if (act.run) Bun.spawnSync(["sh", "-c", act.run]);
  if (act.fail) {
    process.stderr.write(`Error: ${act.fail}\n`);
    process.exit(4);
  }
  if (!alive(pane)) {
    process.stderr.write(`Error: block target "${pane}" not found\n`);
    process.exit(3);
  }
  console.log(JSON.stringify({ last_exit: null }));
} else if (command === "send" || command === "send-key") {
  const pane = option(args, "-b");
  if (!alive(pane)) {
    process.stderr.write(`Error: block target "${pane}" not found\n`);
    process.exit(3);
  }
  const text = command === "send" ? (args.at(-1) ?? "") : args.at(-1) === "enter" ? "\r" : "";
  appendFileSync(join(panes, `${pane.replace("block:fake-", "")}.input`), text);
} else if (command === "block" && args[0] === "close") {
  const pane = args[1] ?? "";
  appendFileSync(join(dir, "closed"), `${pane}\n`);
  if (!alive(pane)) {
    process.stderr.write(`Error: block target "${pane}" not found\n`);
    process.exit(3);
  }
  process.kill(Number(readFileSync(pidFile(pane), "utf8")), "SIGTERM");
  for (let waited = 0; alive(pane) && waited < 100; waited++) Bun.sleepSync(20);
} else {
  process.stderr.write(`fake rex: unsupported command: ${process.argv.slice(2).join(" ")}\n`);
  process.exit(2);
}
