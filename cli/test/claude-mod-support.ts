// Runs the bundled module's registered hooks on a scripted Claude host.
// Reloaded instances share only the filesystem and the foreground session.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../events";
import type { Launch } from "./fakes/harness";

interface Script {
  state: { status: string; waitingFor?: string };
  beforeTake?: () => void;
  beforeSample?: () => void;
  submits: { text: string; asUser: boolean }[];
  drop?: string;
  promptId?: string;
  session?: string;
  afterTake?: () => void;
  submission?: Promise<void>;
  failOnce?: Set<string>;
}

export async function loadClaudeMod(launch: Launch, script: Script, env = launch.env) {
  const path = launch.argv[launch.argv.indexOf("--plugin-dir") + 1]!;
  const manifest = JSON.parse(readFileSync(join(path, "hooks/hooks.json"), "utf8"));
  const { register } = await import(join(path, "hooks", manifest.modules[0]));
  const id = launch.argv[launch.argv.indexOf(launch.argv.includes("--resume") ? "--resume" : "--session-id") + 1]!;
  const host = {
    env: { get: (key: string) => env[key] },
    fs: {
      list: (dir: string) => readdirSync(dir).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs })),
      exists: existsSync,
      read(file: string) {
        if (file.includes("/ask-")) script.beforeSample?.();
        if (file.includes("/offer-")) script.beforeTake?.();
        return readFileSync(file, "utf8");
      },
      write: writeFileSync,
      remove: rmSync,
      rename(from: string, to: string) {
        renameSync(from, to);
        if (to.includes("/taken-")) script.afterTake?.();
      },
    },
    session: {
      id: () => script.session ?? id,
      info: () => ({ state: script.state, promptId: script.promptId ?? "plugin-prompt" }),
    },
    prompt: {
      async submit(data: { text: string; asUser: boolean }) {
        script.submits.push(data);
        await script.submission;
        if (!script.drop)
          await fire("session.append", {
            door: "prompt",
            message: { content: [{ type: "text", text: data.text }] },
            origin: { kind: "plugin", name: "keylight-tell" },
          });
        return script.drop ? { drop: script.drop } : data;
      },
    },
    process: {
      run(args: string[], { stdin }: { stdin: string }) {
        const kind = args.at(-1)!;
        if (script.failOnce?.delete(kind)) return { exitCode: 1, stderr: "transport unavailable" };
        const result = recordHook(kind, stdin, env);
        return typeof result === "string"
          ? { exitCode: 1, stderr: result }
          : { exitCode: 0, stdout: result?.output ?? "" };
      },
    },
    clock: {
      every(ms: number, fn: () => Promise<void>) {
        if (ms !== 250) throw new Error(`Unexpected polling interval ${ms}`);
        timer = setInterval(fn, 20);
      },
    },
  };
  type Hook = (api: typeof host, event: object, next: (event: object) => void) => Promise<void>;
  const hooks = new Map<string, Hook>();
  let timer: ReturnType<typeof setInterval>;
  register((name: string, filter: object | Hook, handler?: Hook) => hooks.set(name, handler ?? (filter as Hook)));
  const fire = (name: string, event: object) => hooks.get(name)!(host, event, () => {});
  await fire("session.start", {});
  return { fire, [Symbol.dispose]: () => clearInterval(timer) };
}
