// Steering a step and the interruptions its runner surfaces, through the real
// chain: each step's runner a real process in a fake Rex pane, its session a
// fake harness that runs its hooks with payloads recorded from live sessions.
// The test plays the supervisor with its own commands and reads the program
// status the runner wrote to its pane's terminal.

import { describe, expect, test } from "bun:test";
import type { Move } from "./fakes/harness";
import { statusFacts, stepRecords } from "./run-support";
import { PAIR, stillPending, supervised } from "./supervised-support";
import { eventually, type FakeRex, keylight, spawnKeylight, tempRepo } from "./support";

const STEP = "research-questions";
const DOCUMENT = { "01-research-questions-demo.md": "# Questions\n" };
const PANE = "block:fake-1";
const STAYS: Move = { awaitCue: "never" };
const typed: Move = { hook: "prompt", payload: "prompt" };

const wait = async () => (await keylight("task", "wait")).stdout;
const state = (repo: ReturnType<typeof tempRepo>, step = STEP) => stepRecords(repo)[step]?.state;
/** The pane's latest program status once it reads `msg`: the runner records a state before it reports it. */
const shows = (rex: FakeRex, msg: string) =>
  eventually(() => rex.statuses(PANE).at(-1)?.msg === msg && rex.statuses(PANE).at(-1), `Rex to show "${msg}"`);
const requested = (repo: ReturnType<typeof tempRepo>) => {
  const now = state(repo, "tdd");
  return now?.is === "permission" ? now.request : undefined;
};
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
    expect(await shows(rex, `${STEP} is held until you hand it back in the supervisor`)).toEqual({
      state: "blocked",
      id: "keylight",
      app: "keylight",
      kind: "question",
      title: `demo · ${STEP}`,
      msg: `${STEP} is held until you hand it back in the supervisor`,
    });

    expect(await keylight("step", "release")).toEqual({
      code: 0,
      stdout: `Released ${STEP}. Its runner in pane ${PANE} concludes it once it has delivered and its turn has ended.\n`,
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
      stdout: `Released ${STEP}. Its runner in pane ${PANE} concludes it once it has delivered and its turn has ended.\n`,
    });
    expect(state(repo)).toEqual({ is: "working" });

    // With no wait running in between, the second hold is news all the same.
    harness.cue("again");
    await eventually(() => state(repo)?.is === "held", "the step to be held again");
    expect(await wait()).toBe(held(""));

    expect((await keylight("step", "release")).code).toBe(0);
    harness.cue("finish");
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
  }, 30_000);

  test("a release is refused for an interactive step, and for a task with no open step", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "default: one\nworkflows:\n  one: { description: A test workflow., steps: [tdd] }\n",
    );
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
        "keylight: tdd is interactive: typing in it holds nothing, so there is nothing to release.\nNext:  keylight step answer <done | done-stop | open>\n",
    });
  }, 30_000);

  test("a release of an interactive step that concludes on its delivery points at no answer", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "default: one\nworkflows:\n  one: { description: A test workflow., steps: [tdd] }\nsteps:\n  tdd: { confirm: false }\n",
    );
    fixture.harness.plan({ tdd: [{ session: [{ hook: "prompt" }, STAYS] }] });
    await keylight("step", "open");
    await eventually(() => state(repo, "tdd")?.is === "working", "tdd to start");
    expect(await keylight("step", "release")).toMatchObject({
      code: 1,
      stderr: "keylight: tdd is interactive: typing in it holds nothing, so there is nothing to release.\n",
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
    expect(await shows(rex, `${STEP} stopped without delivering`)).toMatchObject({
      state: "blocked",
      kind: "question",
    });

    const next = spawnKeylight(["task", "wait"]);
    harness.cue("returned");
    await eventually(() => state(repo)?.is === "working", "the step to go on");
    expect(await stillPending(next)).toBe(true);
    harness.cue("stops");
    expect((await next).stdout).toBe(stalled);

    expect((await keylight("step", "answer", "done")).code).toBe(0);
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
  }, 30_000);

  test("a session no hook reports from has not started, until its first hook arrives, which the wait reports", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\n`);
    const { harness, rex } = fixture;
    harness.plan({ [STEP]: [{ session: [{ awaitCue: "trusted" }, { hook: "prompt", payload: "prompt" }, STAYS] }] });

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "not-started", "the session to count as not started");
    expect(await wait()).toBe(
      `${STEP} has not started in pane ${PANE}: no hook has reported from its session. Its harness may be asking there, such as to trust the folder or keylight's hooks, or to add the task folder, or may be slow to start. The wait reports when it starts.\n`,
    );
    expect(
      await shows(rex, `${STEP} has not started: its harness may be asking something, or be slow to start`),
    ).toMatchObject({ state: "blocked", kind: "permission" });

    const started = wait();
    harness.cue("trusted");
    await eventually(() => state(repo)?.is === "working", "the session to start");
    expect(stepRecords(repo)[STEP]?.session?.id).toBe("codex-thread");
    expect(await shows(rex, `${STEP} is working`)).toMatchObject({ state: "working" });
    expect(await started).toBe(`${STEP} is working in pane ${PANE}.\n`);
  }, 30_000);

  test("confirmed Claude Code prompts are reported once each, even with identical text", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "default: one\nworkflows:\n  one: { description: A test workflow., steps: [tdd] }\n",
    );
    const { harness, rex } = fixture;
    const notification: Move = { hook: "permission-prompt", payload: "permission-prompt" };
    harness.plan({
      tdd: [
        {
          session: [
            { hook: "prompt" },
            { hook: "permission", payload: "permission" },
            notification,
            { awaitCue: "repeat" },
            { hook: "tool-end", payload: "tool-end" },
            { hook: "permission", payload: "permission" },
            notification,
            { awaitCue: "approved" },
            { hook: "tool-end", payload: "tool-end" },
            STAYS,
          ],
        },
      ],
    });
    const asking = `tdd had a confirmed permission prompt. Check pane ${PANE} if it is still open.\n`;

    await keylight("step", "open");
    const first = await eventually(() => requested(repo), "the confirmed prompt");
    expect(await wait()).toBe(asking);
    expect(await shows(rex, "tdd waits for a permission")).toMatchObject({ state: "blocked", kind: "permission" });

    const next = spawnKeylight(["task", "wait"]);
    expect(await stillPending(next)).toBe(true);
    harness.cue("repeat");
    await eventually(() => requested(repo) && requested(repo) !== first, "the repeated prompt");
    expect((await next).stdout).toBe(asking);
    harness.cue("approved");
    await eventually(() => state(repo, "tdd")?.is === "working", "the session to move past approval");
  }, 30_000);

  test("an autonomous clean exit without delivery fails even when local evidence exists", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\n`);
    const { harness, rex } = fixture;
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            { write: DOCUMENT },
            { hook: "permission", payload: "permission" },
            { exit: 0 },
          ],
        },
      ],
    });

    expect((await keylight("step", "open")).code).toBe(0);
    const problem = "the session exited without delivering";
    await eventually(() => state(repo)?.is === "problem", "the runner to reject the clean exit");
    expect(stepRecords(repo)[STEP]).toMatchObject({ status: "open", state: { is: "problem", problem } });
    expect(await wait()).toBe(`${STEP} stopped at a problem: ${problem}.\nNext:  keylight step open\n`);
    expect(rex.splits()).toHaveLength(1);
    expect(rex.statuses(PANE).filter(({ kind }) => kind === "permission")).toEqual([]);
  }, 30_000);

  test.each(["recovers", "stalls"] as const)(
    "a Codex request stays in its pane when the step %s",
    async (outcome) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\n`);
      const { harness, rex } = fixture;
      const request: Move = { hook: "permission", payload: "permission" };
      const finish: Move[] = outcome === "recovers" ? [{ write: DOCUMENT }, { run: "keylight step deliver" }] : [];
      const afterTurn: Move[] = outcome === "stalls" ? [{ awaitCue: "quit" }, { exit: 2 }] : [STAYS];
      harness.plan({
        [STEP]: [
          {
            session: [
              { hook: "prompt" },
              request,
              { awaitCue: "approved-tool-finishes" },
              { hook: "tool-end", payload: "tool-end" },
              request,
              { awaitCue: "denied" },
              ...finish,
              { hook: "turn-end" },
              ...afterTurn,
            ],
          },
        ],
        research: [{ session: [{ hook: "prompt" }, STAYS] }],
      });

      await keylight("step", "open");
      expect(await wait()).toBe(`${STEP} is working in pane ${PANE}.\n`);
      const next = spawnKeylight(["task", "wait"]);
      expect(await stillPending(next, 1500)).toBe(true);
      expect(state(repo)).toEqual({ is: "working" });
      expect(rex.statuses(PANE).filter(({ kind }) => kind === "permission")).toEqual([]);

      harness.cue("approved-tool-finishes");
      harness.cue("denied");
      if (outcome === "recovers") {
        expect((await next).stdout).toContain("research is working");
        expect(stepRecords(repo)[STEP]?.status).toBe("done");
      } else {
        expect((await next).stdout).toContain(
          `${STEP} stalled in pane ${PANE}: its session stopped without delivering.`,
        );
        const again = spawnKeylight(["task", "wait"]);
        expect(await stillPending(again)).toBe(true);
        harness.cue("quit");
        expect((await again).stdout).toContain(`${STEP} stopped at a problem: the session exited with status 2.`);
        expect(rex.statuses(PANE).filter(({ kind }) => kind === "permission")).toEqual([]);
      }
    },
    30_000,
  );
});
