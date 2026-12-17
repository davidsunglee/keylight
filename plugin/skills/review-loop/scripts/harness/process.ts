/** Where a started process reads its input and writes its output: the caller's terminal, nothing, or an open file. */
type Stdio = "inherit" | "ignore" | number;

export interface ProcessIo {
  cwd: string;
  env: Record<string, string | undefined>;
  stdin: Stdio;
  stdout: Stdio;
  stderr: Stdio;
}

export interface StartedProcess {
  pid: number;
  exited: Promise<number>;
  /** Ends the process and resolves once it has exited. */
  end(): Promise<void>;
}

const END_GRACE_MS = 5000;

/** Starts a harness process. Ending it asks first, then forces a process that ignores the request. */
export function startProcess(argv: string[], { cwd, env, stdin, stdout, stderr }: ProcessIo): StartedProcess {
  const child = Bun.spawn(argv, { cwd, env, stdio: [stdin, stdout, stderr] });
  return {
    pid: child.pid,
    exited: child.exited,
    async end() {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), END_GRACE_MS);
      await child.exited;
      clearTimeout(killer);
    },
  };
}

/** Whether a process with this id is still running. A process another user owns still counts. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
