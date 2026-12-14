// What the supervised run's test files share: a fake harness and fake Rex on
// PATH, this process in the supervisor's pane, and the moves of a session that
// delivers its step.

import type { Move } from "./fakes/harness";
import { writeWorkflows } from "./run-support";
import { fakeHarness, fakeRex, scopedEnv, type TempRepo } from "./support";

export const PAIR =
  "defaults: { workflow: pair }\nworkflows:\n  pair: { description: A test workflow., steps: [research-questions, research] }\n";
export const SUPERVISOR = "block:supervisor";

export const delivers = (file: string, ...after: Move[]): Move[] => [
  { hook: "prompt" },
  { write: { [file]: "# Done\n" } },
  { run: "keylight step deliver" },
  { hook: "turn-end" },
  ...after,
];

/**
 * The fakes for a supervised run, with this process in the pane SUPERVISOR,
 * which the fake Rex counts as gone, and in no harness session of its own.
 */
export function supervised(repo: TempRepo, workflows = PAIR) {
  writeWorkflows(repo, workflows);
  const harness = fakeHarness();
  const rex = fakeRex(repo.home);
  const env = scopedEnv({
    REX_BLOCK: SUPERVISOR,
    KEYLIGHT_WAIT_SCALE: "0.2",
    CLAUDE_CODE_SESSION_ID: undefined,
    CODEX_THREAD_ID: undefined,
  });
  return {
    harness,
    rex,
    [Symbol.dispose]: () => {
      rex[Symbol.dispose]();
      harness[Symbol.dispose]();
      env[Symbol.dispose]();
    },
  };
}

/** Whether `promise` is still pending after `ms`. */
export async function stillPending(promise: Promise<unknown>, ms = 400): Promise<boolean> {
  const pending = Symbol("pending");
  return (await Promise.race([promise, Bun.sleep(ms).then(() => pending)])) === pending;
}
