// Steering a step and the interruptions its runner surfaces, through the real
// chain: each step's runner a real process in a fake Rex pane, its session a
// fake harness that runs its hooks with payloads recorded from live sessions.
// The test plays the supervisor with its own commands and reads the program
// status the runner wrote to its pane's terminal.

import { describe, expect, test } from "bun:test";
import type { Move } from "./fakes/harness";
import { statusFacts, stepRecords } from "./run-support";
import { PAIR, stillPending, supervised } from "./supervised-support";
import { eventually, keylight, spawnKeylight, tempRepo } from "./support";

const STEP = "research-questions";
const DOCUMENT = { "01-research-questions-demo.md": "# Questions\n" };
const PANE = "block:fake-1";
const STAYS: Move = { awaitCue: "never" };
const typed: Move = { hook: "prompt", payload: "prompt" };

const wait = async () => (await keylight("task", "wait")).stdout;
const state = (repo: ReturnType<typeof tempRepo>, step = STEP) => stepRecords(repo)[step]?.state;
const held = (delivered: string) =>
  `${STEP} is held in pane ${PANE}: the person typed into it, so it waits for them to hand it back${delivered}.\nNext:  keylight step release\n`;

describe.serial("steering an autonomous step", () => {
  test("typing holds the step past its delivery, and a release concludes it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            typed,
            { awaitCue: "deliver" },
            { write: DOCUMENT },
            { run: "keylight step deliver" },
            { hook: "turn-end", payload: "turn-end" },
            STAYS,
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "held", "the step to be held");
    expect(await wait()).toBe(held(""));
    harness.cue("deliver");
    expect(await wait()).toBe(held(", and it has delivered"));
    expect(state(repo)).toEqual({ is: "held", delivered: true });
    expect((await statusFacts()).steps[0]).toMatchObject({ step: STEP, status: "open", state: "held" });
    expect(rex.statuses(PANE).at(-1)).toEqual({
      state: "blocked",
      id: "keylight",
      app: "keylight",
      kind: "question",
      title: `demo · ${STEP}`,
      msg: `${STEP} is held until you hand it back in the supervisor`,
    });

    expect(await keylight("step", "release")).toEqual({
      code: 0,
      stdout: `Released ${STEP}. Its runner in pane ${PANE} concludes it.\n`,
      stderr: "",
    });
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
    expect(rex.statuses(PANE)[0]).toMatchObject({ state: "working", msg: `${STEP} is working` });
  }, 30_000);

  test("a release before the delivery lets the step go on, and typing again holds it again", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness } = fixture;
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            typed,
            { awaitCue: "again" },
            typed,
            { awaitCue: "finish" },
            { write: DOCUMENT },
            { run: "keylight step deliver" },
            { hook: "turn-end" },
            STAYS,
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "held", "the step to be held");
    expect(await wait()).toBe(held(""));
    expect(await keylight("step", "release")).toMatchObject({
      stdout: `Released ${STEP}. Its runner in pane ${PANE} concludes it once it delivers.\n`,
    });
    await eventually(() => state(repo)?.is === "working", "the step to go on");

    const renewed = spawnKeylight(["task", "wait"]);
    expect(await stillPending(renewed)).toBe(true);
    harness.cue("again");
    expect((await renewed).stdout).toBe(held(""));

    expect((await keylight("step", "release")).code).toBe(0);
    harness.cue("finish");
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
  }, 30_000);

  test("a release is refused for an interactive step, and for a task with no open step", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, "default: one\nworkflows:\n  one: [tdd]\n");
    expect(await keylight("step", "release")).toMatchObject({
      code: 1,
      stderr: "keylight: demo has no open step to release.\n",
    });
    fixture.harness.plan({ tdd: [{ session: [{ hook: "prompt" }, STAYS] }] });
    await keylight("step", "open");
    await eventually(() => state(repo, "tdd")?.is === "working", "tdd to start");
    expect(await keylight("step", "release")).toMatchObject({
      code: 1,
      stderr:
        "keylight: tdd is interactive: it waits for the person's answer, not a release.\nNext:  keylight step answer <done | done-stop | open>\n",
    });
  }, 30_000);
});

describe.serial("interruptions", () => {
  test("a stalled step is reported, goes on quietly when background work returns, and is reported again", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            { write: DOCUMENT },
            { hook: "turn-end", payload: "turn-end" },
            { awaitCue: "returned" },
            { hook: "prompt", payload: "prompt-task-notification" },
            { hook: "turn-end", payload: "turn-end-background" },
            { awaitCue: "stops" },
            { hook: "turn-end" },
            STAYS,
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });
    const stalled = `${STEP} stalled in pane ${PANE}: its session stopped without delivering. The person can carry it on there, or say it is done.\nNext:  keylight step answer done\n`;

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "stalled", "the step to stall");
    expect(await wait()).toBe(stalled);
    expect(rex.statuses(PANE).at(-1)).toMatchObject({ state: "blocked", kind: "question" });

    const next = spawnKeylight(["task", "wait"]);
    harness.cue("returned");
    await eventually(() => state(repo)?.is === "working", "the step to go on");
    expect(await stillPending(next)).toBe(true);
    harness.cue("stops");
    expect((await next).stdout).toBe(stalled);

    expect((await keylight("step", "answer", "done")).code).toBe(0);
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
  }, 30_000);

  test("a session no hook reports from has not started, until its first hook arrives", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\n`);
    const { harness, rex } = fixture;
    harness.plan({ [STEP]: [{ session: [{ awaitCue: "trusted" }, { hook: "prompt", payload: "prompt" }, STAYS] }] });

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "not-started", "the session to count as not started");
    expect(await wait()).toBe(
      `${STEP} has not started in pane ${PANE}: no hook has reported from its session. Its harness may be asking there to trust keylight's hooks.\n`,
    );
    expect(rex.statuses(PANE).at(-1)).toMatchObject({ state: "blocked", kind: "permission" });

    harness.cue("trusted");
    await eventually(() => state(repo)?.is === "working", "the session to start");
    expect(stepRecords(repo)[STEP]?.session?.id).toBe("codex-thread");
    expect(rex.statuses(PANE).at(-1)).toMatchObject({ state: "working" });
  }, 30_000);

  test("parallel permission requests stand until each tool call finishes or a turn ends with nothing running", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, "default: one\nworkflows:\n  one: [tdd]\n");
    const { harness, rex } = fixture;
    harness.plan({
      tdd: [
        {
          session: [
            { hook: "prompt" },
            { hook: "permission", payload: "permission" },
            { hook: "tool-end", payload: "tool-end" },
            { awaitCue: "parallel" },
            { hook: "permission", payload: "permission-subagent" },
            { hook: "permission", payload: "permission-subagent-denied" },
            { awaitCue: "approve" },
            { hook: "tool-end", payload: "tool-end-subagent" },
            { hook: "turn-end", payload: "turn-end-background" },
            { awaitCue: "ends" },
            { hook: "turn-end", payload: "turn-end" },
            STAYS,
          ],
        },
      ],
    });
    const asking = `tdd waits at a permission prompt in pane ${PANE}.\n`;

    await keylight("step", "open");
    await eventually(() => state(repo, "tdd")?.is === "working", "tdd to start");
    // Longer than the wait for a request to count, which a request answered at once never reaches.
    await Bun.sleep(1500);
    expect(state(repo, "tdd")).toEqual({ is: "working" });

    harness.cue("parallel");
    await eventually(() => state(repo, "tdd")?.is === "permission", "the requests to stand");
    expect(await wait()).toBe(asking);
    expect(rex.statuses(PANE).at(-1)).toMatchObject({
      state: "blocked",
      kind: "permission",
      msg: "tdd waits for a permission",
    });

    harness.cue("approve");
    await Bun.sleep(500);
    expect(state(repo, "tdd")?.is).toBe("permission");
    harness.cue("ends");
    await eventually(() => state(repo, "tdd")?.is === "waiting", "the denied request to clear");
    expect(rex.statuses(PANE).at(-1)).toMatchObject({ kind: "question", msg: "tdd waits for you in its pane" });
  }, 30_000);

  test("a Codex request clears once its tool call finishes", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      'default: one\nworkflows:\n  one: [tdd]\nprofiles:\n  default:\n    "*": { harness: codex }\n',
    );
    const { harness } = fixture;
    harness.plan({
      tdd: [
        {
          session: [
            { hook: "prompt", payload: "prompt" },
            { hook: "permission", payload: "permission" },
            { awaitCue: "approve" },
            { hook: "tool-end", payload: "tool-end" },
            STAYS,
          ],
        },
      ],
    });

    await keylight("step", "open");
    await eventually(() => state(repo, "tdd")?.is === "permission", "the request to stand");
    harness.cue("approve");
    await eventually(() => state(repo, "tdd")?.is === "working", "the request to clear");
  }, 30_000);
});
