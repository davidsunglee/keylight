// Runs the bundled module's registered hooks on a scripted Claude host.
// Reloaded instances share only the filesystem and the foreground session.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../events";
import type { Launch } from "./fakes/harness";

interface Script {
  state: { status: string; waitingFor?: string };
  beforeTake?: () => void;
  submits: { text: string; asUser: boolean }[];
  drop?: string;
}

export async function loadClaudeMod(launch: Launch, script: Script, env = launch.env) {
  const path = launch.argv[launch.argv.indexOf("--plugin-dir") + 1]!;
  const manifest = JSON.parse(readFileSync(join(path, "hooks/hooks.json"), "utf8"));
  const { register } = await import(join(path, "hooks", manifest.modules[0]));
  const id = launch.argv[launch.argv.indexOf(launch.argv.includes("--resume") ? "--resume" : "--session-id") + 1]!;
  const host = {
    env: { get: (key: string) => env[key] },
    fs: {
      list: (dir: string) => readdirSync(dir, { withFileTypes: true }),
      exists: existsSync,
      read(file: string) {
        if (file.includes("/offer-")) script.beforeTake?.();
        return readFileSync(file, "utf8");
      },
      write: writeFileSync,
      remove: rmSync,
      rename: renameSync,
    },
    session: { id: () => id, info: () => ({ state: script.state }) },
    prompt: {
      submit(data: { text: string; asUser: boolean }) {
        script.submits.push(data);
        return script.drop ? { drop: script.drop } : data;
      },
    },
    process: {
      run(args: string[], { stdin }: { stdin: string }) {
        const error = recordHook(args.at(-1)!, stdin, env);
        return { exitCode: error ? 1 : 0, stderr: error };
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
  register((name: string, handler: Hook) => hooks.set(name, handler));
  const fire = (name: string, event: object) => hooks.get(name)!(host, event, () => {});
  await fire("session.start", {});
  return { fire, [Symbol.dispose]: () => clearInterval(timer) };
}
