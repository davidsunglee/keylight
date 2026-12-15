// Confirming a step from the supervisor, through the real chain: each step's
// runner a real process in a fake Rex pane, its session a fake harness. The
// test plays the supervisor with its own commands: `keylight step open`,
// `keylight task wait`, `keylight step answer`.

import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../hooks";
import { loadClaudeMod } from "./claude-mod-support";
import type { Move } from "./fakes/harness";
import { done, readRecord, statusFacts, stepRecords, valueAfter, writeRecord, writeWorkflows } from "./run-support";
import { delivers, stillPending, supervised } from "./supervised-support";
import {
  atTerminal,
  eventReader,
  eventually,
  keylight,
  scopedEnv,
  spawnKeylight,
  type TempRepo,
  tempRepo,
} from "./support";

const TWO =
  "defaults: { workflow: two }\nworkflows:\n  two: { description: A test workflow., steps: [tdd, structure-outline] }\n";
const AWAITS = "tdd is delivered and awaits the person's confirmation: 03-tdd-demo.md.\n";
const ANSWER = "Next:  keylight step answer --task demo <done | done-stop | open>\n";
const STAYS: Move = { awaitCue: "never" };

/** The tdd session: it starts, waits for the cue to deliver, delivers, and stays open. */
const deliversOnCue = [{ hook: "prompt" as const }, { awaitCue: "deliver" }, ...delivers("03-tdd-demo.md").slice(1)];

const wait = () => keylight("task", "wait");

describe.serial("confirming a step from the supervisor", () => {
  test("a delivered step is reported once, and done concludes it and opens the next interactive step with focus", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    harness.plan({
      tdd: [{ session: deliversOnCue }],
      "structure-outline": [{ session: [{ hook: "prompt" }, STAYS] }],
    });

    await keylight("step", "open");
    expect(await wait()).toEqual({
      code: 0,
      stdout: "tdd is open in pane block:fake-1 for the person to work in.\n",
      stderr: "",
    });
    harness.cue("deliver");
    expect(await wait()).toEqual({ code: 0, stdout: AWAITS + ANSWER, stderr: "" });
    expect((await statusFacts()).needs).toBe(AWAITS.trim());

    const again = spawnKeylight(["task", "wait"]);
    expect(await stillPending(again)).toBe(true);
    expect(await keylight("step", "answer", "done")).toEqual({
      code: 0,
      stdout: "Answered done for tdd. Its runner in pane block:fake-1 acts on it.\n",
      stderr: "",
    });
    expect(await again).toEqual({
      code: 0,
      stdout: "structure-outline is open in pane block:fake-2 for the person to work in.\n",
      stderr: "",
    });
    expect(stepRecords(repo).tdd).toMatchObject({ status: "done", answer: { outcome: "done" } });
    expect(rex.splits().map(({ side, focus }) => [side, focus])).toEqual([
      ["right", "true"],
      ["below", "true"],
    ]);
    await eventually(() => !rex.alive("block:fake-1"), "the tdd pane to close");
  }, 30_000);

  test("done-stop concludes the step and stops, and the stop is reported once its runner has exited", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    harness.plan({ tdd: [{ session: delivers("03-tdd-demo.md") }] });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery");
    expect((await wait()).stdout).toBe(AWAITS + ANSWER);
    expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
    expect(await wait()).toEqual({
      code: 0,
      stdout: "Stopped before structure-outline.\nNext:  keylight step open\n",
      stderr: "",
    });
    await eventually(() => !rex.alive("block:fake-1"), "the tdd pane to close");
    expect(rex.screen("block:fake-1")).toContain("Stopped before structure-outline.\nNext:  keylight step open");
    expect(stepRecords(repo).tdd?.status).toBe("done");
    expect(readRecord(repo).runner).toBeUndefined();
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("open sends the delivery back to the live session, and its next delivery is reported afresh", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    const deliversAgainOn = (cue: string) => [{ awaitCue: cue }, ...delivers("03-tdd-demo.md")];
    harness.plan({
      tdd: [{ session: [...delivers("03-tdd-demo.md"), ...deliversAgainOn("again"), ...deliversAgainOn("third")] }],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery");
    expect((await wait()).stdout).toBe(AWAITS + ANSWER);
    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo).tdd?.state?.is === "waiting", "the delivery to be sent back");

    const reported = spawnKeylight(["task", "wait"]);
    expect(await stillPending(reported)).toBe(true);
    harness.cue("again");
    expect((await reported).stdout).toBe(AWAITS + ANSWER);

    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo).tdd?.state?.is === "waiting", "the delivery to be sent back again");
    harness.cue("third");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery made while no one waited");
    expect((await wait()).stdout).toBe(AWAITS + ANSWER);
    expect(rex.alive("block:fake-1")).toBe(true);
    expect(harness.launches()).toHaveLength(1);
  }, 30_000);

  test("quitting a session delivers it, and open resumes the same session in the same pane", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    harness.plan({
      tdd: [
        { session: [{ hook: "prompt" }, { write: { "03-tdd-demo.md": "# TDD\n" } }, { exit: 0 }] },
        { session: [{ hook: "prompt" }, STAYS] },
      ],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the quit to count as a delivery");
    readRecord(repo).keepNote("tdd", "Mind the cache");
    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(() => harness.launches()[1], "the session to be resumed");
    const [first, resumed] = harness.launches();
    expect(valueAfter(resumed!, "--resume")).toBe(valueAfter(first!, "--session-id"));
    expect(resumed?.argv[2]).toStartWith(
      "The person says the step is not complete yet. Ask them what is missing.\n\nA note from the user for this step: Mind the cache\n\nWhile you work, the person can send this step new instructions through keylight.",
    );
    expect(readRecord(repo).notes("tdd")).toEqual([]);
    expect(resumed?.argv[2]).toEndWith(
      "end your final reply by telling the person that the supervisor is waiting for them to confirm the step there.",
    );
    await eventually(() => stepRecords(repo).tdd?.state?.is === "working", "the step to work again");
    expect(rex.alive("block:fake-1")).toBe(true);
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("done needs the step's evidence, and then concludes a step that never delivered", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness } = fixture;
    harness.plan({
      tdd: [
        { session: [{ hook: "prompt" }, { awaitCue: "write" }, { write: { "03-tdd-demo.md": "# TDD\n" } }, STAYS] },
      ],
      "structure-outline": [{ session: [{ hook: "prompt" }, STAYS] }],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "working", "tdd to start");
    expect(await keylight("step", "answer", "done")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: tdd is not finished: no tdd document was written to the task folder.\n",
    });
    expect(stepRecords(repo).tdd?.answer).toBeUndefined();

    harness.cue("write");
    await eventually(() => existsSync(join(repo.folder("demo"), "03-tdd-demo.md")), "the document");
    expect((await keylight("step", "answer", "done")).code).toBe(0);
    await eventually(() => stepRecords(repo)["structure-outline"]?.state?.is === "working", "the next step");
    expect(stepRecords(repo).tdd?.status).toBe("done");
    expect(eventReader(repo.folder("demo"), "tdd")().map(({ event }) => event)).not.toContain("delivery");
  }, 30_000);

  test("done-stop on the workflow's last step finishes the workflow", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    writeRecord(repo, done("tdd"), { workflow: "two" });
    harness.plan({
      "structure-outline": [
        { session: [...delivers("04-structure-outline-demo.md"), { awaitCue: "quit" }, { exit: 0 }] },
      ],
    });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo)["structure-outline"]?.state?.is === "delivered", "the delivery");
    expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
    await eventually(() => stepRecords(repo)["structure-outline"]?.status === "done", "the step to be done");
    await eventually(
      () => rex.statuses("block:fake-1").at(-1)?.msg === "structure-outline is done, and its session stays open",
      "Rex to show the workflow done",
    );
    harness.cue("quit");
    await eventually(() => !rex.alive("block:fake-1"), "the pane to close");
    expect(rex.screen("block:fake-1")).toContain("demo: the two workflow is complete.");
    expect((await wait()).stdout).toBe("demo: the two workflow is finished.\n");
  }, 30_000);

  test("done on a last step whose session was quit reports the workflow done without a session", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    writeRecord(repo, done("tdd"), { workflow: "two" });
    const document = { "04-structure-outline-demo.md": "# Outline\n" };
    harness.plan({ "structure-outline": [{ session: [{ hook: "prompt" }, { write: document }, { exit: 0 }] }] });

    await keylight("step", "open");
    await eventually(() => stepRecords(repo)["structure-outline"]?.state?.is === "delivered", "the quit delivery");
    expect((await keylight("step", "answer", "done")).code).toBe(0);
    await eventually(() => !rex.alive("block:fake-1"), "the pane to close");
    expect(rex.statuses("block:fake-1").at(-1)).toMatchObject({ state: "done", msg: "structure-outline is done" });
  }, 30_000);

  test("an answer is refused when no step is open, or when it is none of the three", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _fixture = supervised(repo, TWO);
    expect(await keylight("step", "answer", "yes")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: the answer is done, done-stop or open.\nNext:  keylight step answer --help\n",
    });
    expect(await keylight("step", "answer", "done")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: demo has no open step to answer.\n",
    });
  });
});

describe.serial("a runner that stops while a step waits for the person", () => {
  async function deliveredThenClosed(repo: TempRepo, fixture: ReturnType<typeof supervised>) {
    fixture.harness.plan({
      tdd: [{ session: delivers("03-tdd-demo.md") }, { session: [{ hook: "prompt" }, STAYS] }],
      "structure-outline": [{ session: [{ hook: "prompt" }, STAYS] }],
    });
    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery");
    fixture.rex.close("block:fake-1");
    await eventually(() => !fixture.rex.alive("block:fake-1"), "the pane to close");
  }

  test("an answer given while no runner runs is acted on by the next one, without a launch", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    await deliveredThenClosed(repo, fixture);

    expect(await wait()).toEqual({
      code: 0,
      stdout: "tdd is open, and no runner is running it.\nNext:  keylight step open --task demo\n",
      stderr: "",
    });
    expect(await keylight("step", "answer", "done")).toEqual({
      code: 0,
      stdout: "Answered done for tdd, whose pane has closed.\nNext:  keylight step open --task demo\n",
      stderr: "",
    });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => fixture.harness.launches()[1], "the next step's session");
    expect(fixture.harness.launches().map(({ env }) => env.KEYLIGHT_STEP)).toEqual(["tdd", "structure-outline"]);
    expect(fixture.rex.splits().map(({ side, focus, label }) => [side, focus, label])).toEqual([
      ["right", "true", "demo · tdd"],
      ["right", "true", "demo · tdd"],
      ["below", "true", "demo · structure-outline"],
    ]);
  }, 30_000);

  test("an answer for a step a kept session's runner does not run names no runner to act on it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    writeRecord(repo, {
      "research-questions": {},
      research: { harness: "claude", session: "r1" },
      tdd: { status: "open", session: "t1" },
    });
    const kept = fixture.rex.standIn();
    readRecord(repo).takeRunner(kept, () => null);
    readRecord(repo).recordRetained(kept, "research");

    expect(await keylight("step", "answer", "open")).toEqual({
      code: 0,
      stdout: "Answered open for tdd, whose pane has closed.\nNext:  keylight step open --task demo\n",
      stderr: "",
    });
  }, 30_000);

  test("a session sent back while no runner runs is resumed by the next one, told that it was sent back", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    await deliveredThenClosed(repo, fixture);

    expect(await keylight("step", "answer", "open")).toEqual({
      code: 0,
      stdout: "Answered open for tdd, whose pane has closed.\nNext:  keylight step open --task demo\n",
      stderr: "",
    });
    readRecord(repo).keepNote("tdd", "Mind the cache");
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => fixture.harness.launches()[1], "the session to be resumed");
    const [first, resumed] = fixture.harness.launches();
    expect(valueAfter(resumed!, "--resume")).toBe(valueAfter(first!, "--session-id"));
    expect(resumed?.argv[2]).toStartWith(
      "The person says the step is not complete yet. Ask them what is missing.\n\nA note from the user for this step: Mind the cache\n\n",
    );
    expect(readRecord(repo).notes("tdd")).toEqual([]);
  }, 30_000);

  test("done given for a step whose session has no id yet is acted on by the next runner", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    writeRecord(repo, { tdd: { status: "open" } }, { workflow: "two" });
    writeFileSync(join(repo.folder("demo"), "03-tdd-demo.md"), "# TDD\n");
    fixture.harness.plan({ "structure-outline": [{ session: [{ hook: "prompt" }, STAYS] }] });
    expect((await keylight("step", "answer", "done")).code).toBe(0);

    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => fixture.harness.launches()[0], "the next step's session");
    expect(fixture.harness.launches().map(({ env }) => env.KEYLIGHT_STEP)).toEqual(["structure-outline"]);
    expect(stepRecords(repo).tdd).toMatchObject({ status: "done", answer: { outcome: "done" } });
  }, 30_000);

  test("a new runner keeps the delivery waiting without a session, and resumes it when the person sends it back", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    await deliveredThenClosed(repo, fixture);

    const before = stepRecords(repo).tdd?.changedAt;
    expect((await keylight("step", "open")).code).toBe(0);
    const reopened = () => stepRecords(repo).tdd;
    await eventually(
      () => reopened()?.changedAt !== before && reopened()?.state?.is === "delivered",
      "the new runner to take the delivery up",
    );
    await Bun.sleep(300);
    expect(fixture.harness.launches()).toHaveLength(1);

    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(() => fixture.harness.launches()[1], "the session to be resumed");
    expect(valueAfter(fixture.harness.launches()[1]!, "--resume")).toBe(stepRecords(repo).tdd?.session?.id ?? "");
  }, 30_000);

  test("a new runner keeps the time of a delivery made again after the person sent the last back", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, TWO);
    const { harness, rex } = fixture;
    harness.plan({
      tdd: [{ session: [...delivers("03-tdd-demo.md"), { awaitCue: "again" }, ...delivers("03-tdd-demo.md")] }],
    });
    await keylight("step", "open");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the delivery");
    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo).tdd?.state?.is === "waiting", "the delivery to be sent back");
    harness.cue("again");
    await eventually(() => stepRecords(repo).tdd?.state?.is === "delivered", "the second delivery");
    const redelivered = stepRecords(repo).tdd?.state;
    rex.close("block:fake-1");
    await eventually(() => !rex.alive("block:fake-1"), "the pane to close");

    const before = stepRecords(repo).tdd?.changedAt;
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo).tdd?.changedAt !== before, "the new runner to take the step up");
    await Bun.sleep(300);
    expect(stepRecords(repo).tdd?.state).toEqual(redelivered);
    expect(harness.launches()).toHaveLength(1);
  }, 30_000);
});

describe.serial("supervisors", () => {
  test("a second live supervisor is refused unless it takes over, and the first one's wait then exits", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({ "research-questions": [{ session: [{ hook: "prompt" }, STAYS] }] });
    const first = rex.standIn();
    const second = rex.standIn();

    {
      using _pane = scopedEnv({ REX_BLOCK: first });
      expect((await keylight("step", "open")).code).toBe(0);
      expect((await wait()).stdout).toBe("research-questions is working in pane block:fake-1.\n");
    }
    const firstWait = spawnKeylight(["task", "wait"], { env: { REX_BLOCK: first } });
    expect(await stillPending(firstWait)).toBe(true);

    using _pane = scopedEnv({ REX_BLOCK: second });
    expect(await keylight("step", "open")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: demo is supervised from pane ${first}.\nNext:  keylight step open --take-over\n`,
    });
    expect(await keylight("task", "wait")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: demo is supervised from pane ${first}.\n`,
    });
    expect(await keylight("step", "open", "--take-over")).toEqual({
      code: 0,
      stdout: "demo is already running: its runner is live in pane block:fake-1. This pane supervises it.\n",
      stderr: "",
    });
    expect(await firstWait).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: demo is supervised from pane ${second}.\n`,
    });
    expect((await wait()).stdout).toBe("research-questions is working in pane block:fake-1.\n");
    expect(rex.splits()).toHaveLength(1);
  }, 30_000);

  test("autonomous steps go on with the supervisor gone, and a new supervisor hears where the task stands", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo);
    const { harness, rex } = fixture;
    harness.plan({
      "research-questions": [
        { session: [{ hook: "prompt" }, { awaitCue: "go" }, ...delivers("01-research-questions-demo.md").slice(1)] },
      ],
      research: [{ session: delivers("02-research-demo.md", STAYS) }],
    });
    const first = rex.standIn();
    const second = rex.standIn();
    {
      using _pane = scopedEnv({ REX_BLOCK: first });
      expect((await keylight("step", "open")).code).toBe(0);
    }
    rex.close(first);
    harness.cue("go");
    await eventually(() => stepRecords(repo).research?.status === "done", "research to be done", 20_000);

    using _pane = scopedEnv({ REX_BLOCK: second });
    expect(await keylight("step", "open")).toEqual({
      code: 0,
      stdout: "Every step of pair is done for demo.\n",
      stderr: "",
    });
    expect(readRecord(repo).supervisor).toEqual({ pane: second });
    expect(await wait()).toEqual({ code: 0, stdout: "demo: the pair workflow is finished.\n", stderr: "" });
    expect(rex.alive("block:fake-2")).toBe(true);
  }, 30_000);
});

describe.serial("a tell racing completion", () => {
  test.each(["done", "done-stop"] as const)(
    "a full tell turn during the %s evidence check requires a fresh answer",
    async (outcome) => {
      using repo = tempRepo({ tasks: ["demo"] });
      const check = [
        'cd "$KEYLIGHT_TASK_FOLDER"',
        "if mkdir checking 2>/dev/null; then",
        "  for i in $(seq 1 300); do test -f checked && exit 0; sleep 0.05; done",
        "  exit 1",
        "fi",
      ].join("\n");
      using fixture = supervised(
        repo,
        `${TWO}profiles:\n  claude:\n    harness: codex\nsteps:\n  tdd:\n    confirm: false\n    check: |\n      ${check.replaceAll("\n", "\n      ")}\n`,
      );
      const { harness, rex } = fixture;
      const folder = repo.folder("demo");
      harness.plan({
        tdd: [
          {
            session: [
              { hook: "prompt" },
              { hook: "turn-end" },
              { awaitCue: "deliver" },
              { run: "keylight step deliver" },
            ],
          },
          { session: [{ hook: "prompt" }, STAYS] },
        ],
      });
      expect((await keylight("step", "open")).code).toBe(0);
      await eventually(() => stepRecords(repo).tdd?.state?.is === "waiting", "the idle step");
      rex.programStatus("block:fake-1", { app: "codex", state: "done" });
      writeFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
      const answer = spawnKeylight(["step", "answer", outcome]);
      await eventually(() => existsSync(join(folder, "checking")), "the affirmative evidence check");
      expect((await keylight("step", "tell", "tdd", "revise this")).code).toBe(0);
      const sent = await eventually(
        () => harness.launches().find((l) => l.argv[0] === "queue"),
        "a native send during the check",
      );
      const env = harness.launches()[0]!.env;
      const payload = { session_id: "codex-thread", turn_id: "revision", prompt: sent.argv.at(-1) };
      recordHook("prompt", JSON.stringify(payload), env);
      harness.cue("deliver");
      await eventually(() => eventReader(folder, "tdd")().some((e) => e.event === "delivery"), "revision delivery");
      recordHook("turn-end", JSON.stringify(payload), env);
      await eventually(
        () => readRecord(repo).tellHistory("tdd")[0]?.state === "turn ended",
        "a complete revision turn",
      );
      writeFileSync(join(folder, "checked"), "");
      expect((await answer).stdout).toContain("fresh completion answer");
      expect(stepRecords(repo).tdd).toMatchObject({ status: "open", freshAnswer: true });
      rex.close("block:fake-1");
      await eventually(() => !rex.alive("block:fake-1"), "the runner to exit");
      expect((await keylight("step", "open")).code).toBe(0);
      await eventually(() => {
        const resumed = harness.launches().find((l) => l.argv[0] === "resume");
        return (
          resumed &&
          eventReader(folder, "tdd")().some(
            (e) => e.launch === resumed.env.KEYLIGHT_STEP_LAUNCH && e.event === "prompt",
          )
        );
      }, "the replacement runner's opening prompt");
      expect(stepRecords(repo).tdd?.freshAnswer).toBe(true);
      expect((await keylight("step", "answer", outcome)).code).toBe(0);
      await eventually(() => readRecord(repo).isDone("tdd"), "a fresh affirmative answer");
    },
    30_000,
  );
});

describe.serial("revising a delivery after a clean exit", () => {
  for (const program of ["codex", "claude"] as const) {
    test.each(["current", "replacement"] as const)(
      `${program} puts the revision in the %s runner's first message`,
      async (runner) => {
        using repo = tempRepo({ tasks: ["demo"] });
        using fixture = supervised(repo, `${TWO}profiles:\n  claude:\n    harness: ${program}\n`);
        const { harness, rex } = fixture;
        const events = eventReader(repo.folder("demo"), "tdd");
        const opening = () => readRecord(repo).step("tdd");
        const file = "03-tdd-demo.md";
        const deliver =
          program === "codex" ? "env -u KEYLIGHT_STEP_LAUNCH keylight step deliver" : "keylight step deliver";
        harness.plan({
          tdd: [
            {
              session:
                runner === "replacement"
                  ? [{ write: { [file]: "# Done\n" } }, { run: deliver }, { exit: 0 }]
                  : delivers(file, { exit: 0 }),
            },
            { session: [{ awaitCue: "redeliver" }, { run: "keylight step deliver" }, STAYS] },
            { session: [{ hook: "prompt" }, STAYS] },
          ],
        });
        expect((await keylight("step", "open")).code).toBe(0);
        await eventually(
          () => events().some((e) => e.event === "exit") && opening()?.state?.is === "delivered",
          "the quit delivery",
        );
        expect((await wait()).stdout).toBe(AWAITS + ANSWER);
        const before = opening()!.state;
        const session = opening()!.session!.id!;
        if (runner === "replacement") {
          rex.close("block:fake-1");
          await eventually(() => !rex.alive("block:fake-1"), "the original runner to close");
        }
        readRecord(repo).keepNote("tdd", "Retain the original note.");
        const words = ["Use the exact\nfixture.  "];
        if (runner === "replacement") words.push("Cover the empty case, too.");
        const tell = (text: string) => keylight("step", "tell", "tdd", text);
        for (const word of words) expect((await tell(word)).code).toBe(0);
        if (runner === "replacement") expect((await keylight("step", "open")).code).toBe(0);
        const resumed = await eventually(() => harness.launches()[1], "one revision resume");
        expect(resumed.argv).toContain(session);
        expect(resumed.argv).toContain(program === "claude" ? "--resume" : "resume");
        const message = program === "claude" ? resumed.argv[2]! : resumed.argv.at(-1)!;
        const history = () => readRecord(repo).tellHistory("tdd");
        const ref = history()[0]!.ref;
        expect(message).toStartWith(
          `A note from the user for this step [tell ${ref}]:\n${words.join("\n\n")}\n\nThe person says the step is not complete yet.`,
        );
        expect(message).toContain("A note from the user for this step: Retain the original note.");
        expect(message).toContain("keylight step deliver");
        expect(readRecord(repo).notes("tdd")).toEqual([]);
        expect(opening()?.state?.is).not.toBe("delivered");
        const hook = (kind: string, prompt: string, turn = "revision", thread = session, more: object = {}) =>
          recordHook(
            kind,
            JSON.stringify({ session_id: thread, prompt_id: "first", turn_id: turn, prompt, ...more }),
            resumed.env,
          );
        hook("prompt", message, "wrong", "other-session");
        const submits: { text: string; asUser: boolean }[] = [];
        using mod =
          program === "claude"
            ? await loadClaudeMod(resumed, { state: { status: "busy" }, promptId: "first", submits })
            : undefined;
        hook("prompt", message);
        if (mod) {
          await mod.fire("turn.start", { text: `${message} different`, turnId: "quoted" });
          await mod.fire("turn.start", { text: message, turnId: "revision" });
        }
        await eventually(() => history()[0]?.turn === "revision", "the exact resumed first turn");
        expect(
          events().some(
            (e) => e.event === "prompt" && e.launch === resumed.env.KEYLIGHT_STEP_LAUNCH && e.by === "harness",
          ),
        ).toBe(true);
        harness.cue("redeliver");
        await eventually(
          () => events().some((e) => e.event === "delivery" && e.launch === resumed.env.KEYLIGHT_STEP_LAUNCH),
          "the new delivery",
        );
        if (program === "codex" && runner === "current") {
          rex.programStatus("block:fake-1", { app: "codex", state: "working" });
          expect((await tell("One more revision after the delivery.")).code).toBe(0);
          expect(history()[1]?.state).toBe("waiting");
        }
        const stop = hook("turn-end", message);
        if (program === "codex" && runner === "current") {
          // The revision's Stop passes the later tell, so the turn goes on until the session acknowledges it.
          const passed = history().at(-1)!;
          expect(passed).toMatchObject({ hook: "stop", state: "ack requested" });
          expect(stop).toMatchObject({ output: expect.stringContaining('"decision":"block"') });
          {
            using _session = scopedEnv({ ...resumed.env, CODEX_THREAD_ID: session });
            expect((await keylight("step", "ack", passed.ref!)).code).toBe(0);
          }
          hook("turn-end", message, "revision", session, { stop_hook_active: true });
        }
        if (mod) await mod.fire("turn.complete", { turnId: "revision", reason: "answer" });
        await eventually(() => history()[0]?.endedAt, "the reported revision");
        const report = (await wait()).stdout;
        expect(report).toContain(`${ref} ended`);
        for (const item of history().slice(0, words.length)) expect(report).toContain(item.id);
        expect(submits).toHaveLength(0);
        expect(harness.launches()).toHaveLength(2);
        if (history().length === words.length) {
          await eventually(() => opening()?.state?.is === "delivered", "fresh confirmation");
          expect(opening()?.state).not.toEqual(before);
          expect((await wait()).stdout).toBe(AWAITS + ANSWER);
          expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
          expect((await tell("Too late")).code).toBe(1);
        }
      },
      30000,
    );
  }

  test.each(["codex", "claude"])("%s exiting before its first prompt preserves confirmation", async (harness) => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${TWO}profiles:\n  claude:\n    harness: ${harness}\n`);
    fixture.harness.plan({ tdd: [{ session: [{ write: { "03-tdd-demo.md": "# Done" } }, { exit: 0 }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(
      () => readRecord(repo).step("tdd")?.state?.is === "delivered",
      "the session to quit without a prompt",
    );
    expect((await keylight("step", "tell", "tdd", "Revise it.")).stderr).toContain(
      "no identifiable recorded conversation",
    );
    expect(readRecord(repo).tellHistory("tdd")).toHaveLength(0);
    expect((await wait()).stdout).toBe(AWAITS + ANSWER);
  });

  test("an unusable Codex resume preserves the exited delivery for confirmation", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const profile = (args: string) =>
      `${TWO}profiles:\n  claude:\n    harness: codex\n    harness-defaults:\n      codex: { ${args} }\n`;
    using fixture = supervised(repo, profile(""));
    fixture.harness.plan({ tdd: [{ session: delivers("03-tdd-demo.md", { exit: 0 }) }] });
    expect((await keylight("step", "open")).code).toBe(0);
    const events = eventReader(repo.folder("demo"), "tdd");
    await eventually(
      () => events().some((event) => event.event === "exit") && readRecord(repo).step("tdd")?.state?.is === "delivered",
      "the quit delivery",
    );
    fixture.rex.close("block:fake-1");
    await eventually(() => !fixture.rex.alive("block:fake-1"), "the runner to exit");
    writeWorkflows(repo, profile("args: [--sandbox, read-only]"));
    expect((await keylight("step", "tell", "tdd", "Try again")).stderr).toContain(
      "conflicts with keylight's permission settings",
    );
    expect(readRecord(repo).step("tdd")?.withdrawnDelivery).toBeUndefined();
    expect(readRecord(repo).tellHistory("tdd")).toEqual([]);
  });

  test.each(["codex", "claude"])(
    "%s exposes an unobserved first revision turn while the session is open",
    async (harness) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, `${TWO}profiles:\n  claude:\n    harness: ${harness}\n`);
      fixture.harness.plan({ tdd: [{ session: delivers("03-tdd-demo.md", { exit: 0 }) }, { session: [STAYS] }] });
      expect((await keylight("step", "open")).code).toBe(0);
      const events = eventReader(repo.folder("demo"), "tdd");
      await eventually(() => events().some((event) => event.event === "exit"), "the quit delivery");
      expect((await keylight("step", "tell", "tdd", "Revise this.")).code).toBe(0);
      const resumed = await eventually(() => fixture.harness.launches()[1], "the revision child");
      const message = harness === "claude" ? resumed.argv[2] : resumed.argv.at(-1);
      const prompts = harness === "claude" ? [message] : ["Another prompt", message];
      for (const [index, prompt] of prompts.entries()) {
        recordHook(
          "prompt",
          JSON.stringify({
            session_id: readRecord(repo).step("tdd")?.session?.id,
            turn_id: String(index),
            prompt_id: String(index),
            prompt,
          }),
          resumed.env,
        );
      }
      const tell = await eventually(() => {
        const attempt = readRecord(repo).tellHistory("tdd")[0];
        return attempt?.decisionRef ? attempt : undefined;
      }, "the decision for the missing first turn");
      expect(tell.state).toBe("uncertain");
      expect(tell.turn).toBeUndefined();
      expect((await wait()).stdout).toContain(`dismiss tell attempt ${tell.ref}`);
      expect((await keylight("step", "tell", "tdd", "--dismiss", tell.ref!)).code).toBe(0);
      expect(fixture.harness.launches()).toHaveLength(2);
    },
    15000,
  );

  test("a crash after resume spawn waits for the original turn or the person's decision", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${TWO}profiles:\n  claude:\n    harness: codex\n`);
    const { harness, rex } = fixture;
    harness.plan({
      tdd: [
        { session: delivers("03-tdd-demo.md", { exit: 0 }) },
        { session: [STAYS] },
        { session: [{ hook: "prompt" }] },
      ],
    });
    expect((await keylight("step", "open")).code).toBe(0);
    const events = eventReader(repo.folder("demo"), "tdd");
    await eventually(() => events().some((e) => e.event === "exit"), "the delivery's clean exit");
    const note = "Keep the cache intact.";
    readRecord(repo).keepNote("tdd", note);
    expect((await keylight("step", "tell", "tdd", "Revise this once.")).code).toBe(0);
    const resumed = await eventually(() => harness.launches()[1], "a resumed child with no hook yet");
    expect(resumed.argv.at(-1)).toContain(note);
    expect(readRecord(repo).notes("tdd")).toEqual([]);
    rex.close("block:fake-1");
    await eventually(() => !rex.alive("block:fake-1"), "the runner to die after spawn");
    expect((await keylight("step", "open")).code).toBe(0);
    const ref = readRecord(repo).tellHistory("tdd")[0]!.ref;
    expect((await wait()).stdout).toContain(`dismiss tell attempt ${ref}`);
    const payload = JSON.stringify({ session_id: "codex-thread", turn_id: "late", prompt: resumed.argv.at(-1) });
    recordHook("prompt", payload, resumed.env);
    recordHook("turn-end", payload, resumed.env);
    expect((await wait()).stdout).toContain(`${ref} ended`);
    const argumentsUsed = harness.launches().flatMap((launch) => launch.argv);
    for (const words of ["Revise this once.", note])
      expect(argumentsUsed.filter((arg) => arg.includes(words))).toHaveLength(1);
  }, 30000);
});

test.each(["answer", "tell"])(
  "a closed runner preserves the %s that wins the delivery race",
  async (first) => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${TWO}profiles:\n  claude:\n    harness: codex\n`);
    fixture.harness.plan({
      tdd: [{ session: delivers("03-tdd-demo.md", { exit: 0 }) }, { session: [{ awaitCue: "exit" }, { exit: 0 }] }],
    });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => eventReader(repo.folder("demo"), "tdd")().some((e) => e.event === "exit"), "the clean exit");
    fixture.rex.close("block:fake-1");
    await eventually(() => !fixture.rex.alive("block:fake-1"), "the runner to exit");
    const tell = () => keylight("step", "tell", "tdd", "Use the alternative.");
    const answer = () => keylight("step", "answer", "done");
    if (first === "answer") {
      expect((await answer()).code).toBe(0);
      expect((await tell()).stderr).toContain("already been confirmed");
      expect(readRecord(repo).tellHistory("tdd")).toHaveLength(0);
    } else {
      expect((await tell()).code).toBe(0);
      expect((await answer()).stdout).toContain("fresh completion answer");
      expect(readRecord(repo).step("tdd")).toMatchObject({ status: "open", freshAnswer: true, pendingTells: true });
      using _pane = scopedEnv({ REX_BLOCK: fixture.rex.standIn() });
      using _terminal = atTerminal();
      const run = keylight("task", "run", "--supervised", "--until", "tdd");
      const revision = await eventually(() => fixture.harness.launches()[1], "the revision after the premature answer");
      const payload = JSON.stringify({ session_id: "codex-thread", turn_id: "revise", prompt: revision.argv.at(-1) });
      recordHook("prompt", payload, revision.env);
      recordHook("turn-end", payload, revision.env);
      await eventually(() => readRecord(repo).tellHistory("tdd")[0]?.endedAt, "the revision turn to end");
      expect(readRecord(repo).step("tdd")?.freshAnswer).toBe(true);
      expect((await spawnKeylight(["step", "answer", "done"])).code).toBe(0);
      fixture.harness.cue("exit");
      expect((await run).code).toBe(0);
    }
  },
  30000,
);
