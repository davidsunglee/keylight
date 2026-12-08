// Steering a step and the interruptions its runner surfaces, through the real
// chain: each step's runner a real process in a fake Rex pane, its session a
// fake harness that runs its hooks with payloads recorded from live sessions.
// The test plays the supervisor with its own commands and reads the program
// status the runner wrote to its pane's terminal.

import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../hooks";
import { splitPane } from "../rex";
import { eventReader } from "../step-progress";
import type { Move } from "./fakes/harness";
import { readRecord, statusFacts, stepRecords, writeRecord, writeWorkflows } from "./run-support";
import { PAIR, SUPERVISOR, stillPending, supervised } from "./supervised-support";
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
const held = (delivered = false) =>
  `${STEP} is held in pane ${PANE}${delivered ? " and has delivered" : ""}.\nNext:  keylight step release --task demo ${STEP}\n`;
const hold = () => keylight("step", "hold", STEP, "--task", "demo");
const release = () => keylight("step", "release", STEP);

describe.serial("holding an autonomous step", () => {
  test("a named hold survives delivery and a clean exit until release", async () => {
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
            { hook: "turn-end" },
            { exit: 0 },
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });

    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "working", "the step to start");
    expect((await hold()).stdout).toBe(`Held ${STEP}. Release it with keylight step release --task demo ${STEP}.\n`);
    const heldAt = stepRecords(repo)[STEP]?.heldAt;
    expect((await hold()).stdout).toBe(`${STEP} is already held.\n`);
    expect(stepRecords(repo)[STEP]?.heldAt).toBe(heldAt);
    expect(await wait()).toBe(held());
    harness.cue("deliver");
    expect(await wait()).toBe(held(true));
    expect((await statusFacts()).steps[0]).toMatchObject({ step: STEP, status: "open", state: "held" });
    expect(await shows(rex, `${STEP} is held until you hand it back in the supervisor`)).toMatchObject({
      state: "blocked",
      kind: "question",
    });
    expect(harness.runs()).toHaveLength(1);

    expect((await release()).stdout).toContain(`Released ${STEP}.`);
    await eventually(() => stepRecords(repo).research?.status === "open", "the next step to open");
    expect((await hold()).code).toBe(1);
    expect((await release()).code).toBe(1);
    expect(stepRecords(repo).research?.heldAt).toBeUndefined();
  }, 30_000);

  test("Codex prompts attributed to the person do not hold, including after an explicit release", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\n`);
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
            { hook: "turn-end", payload: "turn-end" },
            STAYS,
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });
    await keylight("step", "open");
    await eventually(() => state(repo)?.is === "working", "the step to start");
    expect((await wait()).trim()).toBe(`${STEP} is working in pane ${PANE}.`);
    expect((await keylight("step", "hold", "research")).code).toBe(1);
    expect((await keylight("step", "release", "research")).code).toBe(1);
    expect((await hold()).code).toBe(0);
    expect((await release()).code).toBe(0);
    expect((await release()).stdout).toBe(`${STEP} is already released.\n`);
    harness.cue("again");
    harness.cue("finish");
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the step to conclude");
  }, 30_000);

  test("holds and follow-up turns invalidate the runner's in-flight evidence check", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const check = [
      'cd "$KEYLIGHT_TASK_FOLDER"',
      "mkdir delivered 2>/dev/null && exit 0",
      "for phase in hold prompt completed-turn; do",
      '  if mkdir "$phase-check" 2>/dev/null; then',
      '    for attempt in $(seq 1 300); do test -f "$phase-checked" && exit 0; sleep 0.05; done',
      "    exit 1",
      "  fi",
      "done",
    ].join("\n");
    const steps = `steps:\n  ${STEP}:\n    check: |\n      ${check.replaceAll("\n", "\n      ")}\n`;
    using fixture = supervised(repo, PAIR + steps);
    const { harness, rex } = fixture;
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            { write: DOCUMENT },
            { run: "keylight step deliver" },
            { hook: "turn-end" },
            { awaitCue: "prompt" },
            typed,
            { awaitCue: "end" },
            { hook: "turn-end" },
            { awaitCue: "change-evidence" },
            typed,
            { run: 'rm "$KEYLIGHT_TASK_FOLDER/01-research-questions-demo.md"' },
            { hook: "turn-end" },
            STAYS,
          ],
        },
      ],
      research: [{ session: [{ hook: "prompt" }, STAYS] }],
    });
    const folder = repo.folder("demo");
    await keylight("step", "open");
    await eventually(() => existsSync(join(folder, "hold-check")), "the runner's first completion check");
    expect((await hold()).code).toBe(0);
    writeFileSync(join(folder, "hold-checked"), "");
    await shows(rex, `${STEP} is held until you hand it back in the supervisor`);
    expect(await wait()).toBe(held(true));
    expect((await release()).code).toBe(0);
    await eventually(() => existsSync(join(folder, "prompt-check")), "the runner's second completion check");
    harness.cue("prompt");
    const events = eventReader(folder, STEP);
    await eventually(() => events().at(-1)?.event === "prompt", "follow-up prompt");
    writeFileSync(join(folder, "prompt-checked"), "");
    await Bun.sleep(150);
    expect(stepRecords(repo)[STEP]?.status).toBe("open");
    expect(stepRecords(repo)[STEP]?.heldAt).toBeUndefined();
    harness.cue("end");
    await eventually(() => existsSync(join(folder, "completed-turn-check")), "the runner's third completion check");
    const checked = events();
    harness.cue("change-evidence");
    await eventually(
      () => events().length > checked.length && events().at(-1)?.event === "turn-end",
      "the follow-up to end after removing the evidence",
    );
    writeFileSync(join(folder, "completed-turn-checked"), "");
    await eventually(() => state(repo)?.is === "problem", "the runner to recheck the missing evidence");
    expect(stepRecords(repo)[STEP]?.status).toBe("open");
  }, 30_000);

  test.each([
    "before delivery",
    "after delivery",
    "release while down",
    "with a different harness",
    "sent back to a different harness",
  ] as const)(
    "a held step recovers %s",
    async (when) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo);
      const { harness, rex } = fixture;
      const delivered = when !== "before delivery";
      const deliver: Move[] = [{ write: DOCUMENT }, { run: "keylight step deliver" }, { hook: "turn-end" }];
      harness.plan({
        [STEP]: [
          { session: [{ hook: "prompt" }, { awaitCue: "quit" }, ...(delivered ? deliver : []), { exit: 0 }] },
          { session: [{ hook: "prompt" }, ...deliver, STAYS] },
        ],
        research: [{ session: [{ hook: "prompt" }, STAYS] }],
      });
      await keylight("step", "open");
      await eventually(() => state(repo)?.is === "working", "the step to start");
      expect((await hold()).code).toBe(0);
      const original = stepRecords(repo)[STEP];
      harness.cue("quit");
      const events = eventReader(repo.folder("demo"), STEP);
      if (delivered) {
        await eventually(() => events().at(-1)?.event === "exit", "the session to exit");
        rex.close(PANE);
      }
      await eventually(() => !rex.alive(PANE), "the first runner to exit");
      expect((await hold()).stderr).toContain("has no live supervised runner");
      const releaseOffline = when === "release while down";
      if (releaseOffline) expect((await release()).code).toBe(0);
      const sentBack = when === "sent back to a different harness";
      if (sentBack || when === "with a different harness") {
        const settings = `profiles:\n  default:\n    "*": { harness: codex }\nsteps:\n  ${STEP}: { mode: interactive }\n`;
        writeWorkflows(repo, PAIR + settings);
      }
      await keylight("step", "open");
      if (!releaseOffline) {
        await eventually(() => {
          const current = stepRecords(repo)[STEP];
          const status = rex.statuses("block:fake-2").at(-1);
          return current?.state?.is === "held" && current.state.delivered && status?.state === "blocked";
        }, "replacement runner to wait for release");
        expect(stepRecords(repo)[STEP]).toMatchObject({ heldAt: original?.heldAt, occurrence: original?.occurrence });
        if (sentBack) {
          expect((await keylight("step", "answer", "open")).code).toBe(0);
          await eventually(
            () => events().filter(({ event }) => event === "delivery").length === 2,
            "the replacement session to deliver",
          );
        }
        expect((await release()).code).toBe(0);
      }
      await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the released step to conclude");
      expect(stepRecords(repo)[STEP]?.session).toEqual(
        sentBack ? { harness: "codex", id: "codex-thread" } : original?.session,
      );
      expect(events().filter(({ event }) => event === "launch")).toHaveLength(delivered && !sentBack ? 1 : 2);
    },
    30_000,
  );

  test("the printed release and recovery commands target the same later opening in a shared checkout", async () => {
    using repo = tempRepo({ tasks: ["demo", "other"] });
    const name = "-review changes";
    using fixture = supervised(
      repo,
      `default: pair
workflows:
  pair: { description: A test workflow., steps: [research-questions, "${name}"] }
steps:
  "${name}": { mode: headless, skill: kl:create-research }
`,
    );
    const { harness, rex } = fixture;
    writeRecord(repo, {}, { workflow: "pair" });
    harness.plan({
      [name]: [
        {
          session: [
            { hook: "prompt" },
            { awaitCue: "deliver" },
            { run: "keylight step deliver" },
            { hook: "turn-end" },
            { exit: 0 },
          ],
        },
      ],
    });
    const pane = splitPane(SUPERVISOR, {
      side: "right",
      cwd: repo.checkout,
      label: name,
      focus: false,
      command: ["keylight", "task", "run", "--task", "demo", "--supervised", `--from=${name}`],
    });
    await eventually(() => state(repo, name)?.is === "working", "the later step to start");
    expect((await keylight("step", "open", "--task", "demo")).code).toBe(0);
    const release = `keylight step release --task demo -- '${name}'`;
    expect((await keylight("step", "hold", "--task", "demo", "--", name)).stdout).toBe(
      `Held ${name}. Release it with ${release}.\n`,
    );
    const waitForDemo = () => keylight("task", "wait", "--task", "demo");
    expect((await waitForDemo()).stdout).toBe(`${name} is held in pane ${pane}.\nNext:  ${release}\n`);
    const events = eventReader(repo.folder("demo"), name);
    harness.cue("deliver");
    await eventually(() => events().at(-1)?.event === "exit", "the held session to exit");
    expect(harness.runs()[0]?.stdout).toContain(release);
    rex.close(pane);
    await eventually(() => !rex.alive(pane), "the first runner to close");
    readRecord(repo).releaseRunner(pane);
    const reopen = "keylight step open --task demo";
    expect((await waitForDemo()).stdout).toBe(`${name} is open, and no runner is running it.\nNext:  ${reopen}\n`);
    const listed = await keylight("task", "list");
    expect(Bun.YAML.parse(listed.stdout)).toMatchObject({
      tasks: expect.arrayContaining([expect.objectContaining({ task: "demo", step: name })]),
    });
    const env = { ...process.env, KEYLIGHT_TASK: "other" };
    const released = Bun.spawnSync(["sh", "-c", release], { env });
    expect(released.exitCode).toBe(0);
    expect(released.stdout.toString()).toBe(`Released ${name}, whose pane has closed.\nNext:  ${reopen}\n`);
    expect(Bun.spawnSync(["sh", "-c", reopen], { env }).exitCode).toBe(0);
    await eventually(() => stepRecords(repo)[name]?.status === "done", "the held step to finish");
    expect(stepRecords(repo)[STEP]).toBeUndefined();
    expect(harness.launches()).toHaveLength(1);
  }, 30_000);

  test("answers check evidence and act on the held step running after an earlier open step", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(
      repo,
      "default: pair\nworkflows:\n  pair: { description: A test workflow., steps: [research, research-questions, tdd] }\n",
    );
    const { harness } = fixture;
    writeRecord(repo, { research: { status: "open" } }, { workflow: "pair" });
    harness.plan({
      [STEP]: [
        {
          session: [
            { hook: "prompt" },
            { awaitCue: "deliver" },
            { write: DOCUMENT },
            { run: "keylight step deliver" },
            { hook: "turn-end" },
            STAYS,
          ],
        },
      ],
    });
    splitPane(SUPERVISOR, {
      side: "right",
      cwd: repo.checkout,
      label: STEP,
      focus: false,
      command: ["keylight", "task", "run", "--supervised", "--from", STEP],
    });
    await eventually(() => state(repo)?.is === "working", "the step to start");
    expect((await hold()).code).toBe(0);
    expect((await keylight("step", "answer", "done")).code).toBe(1);
    expect(state(repo)).toEqual({ is: "held", delivered: false });
    harness.cue("deliver");
    await eventually(() => (state(repo) as { delivered?: boolean })?.delivered, "held delivery");
    expect((await keylight("step", "answer", "open")).code).toBe(0);
    await eventually(
      () => state(repo)?.is === "held" && !(state(repo) as { delivered?: boolean }).delivered,
      "the delivery to be sent back",
    );
    expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
    await eventually(() => stepRecords(repo)[STEP]?.status === "done", "the held step to conclude");
    expect(stepRecords(repo).research).toMatchObject({ status: "open" });
    expect(stepRecords(repo).research?.answer).toBeUndefined();
    expect(stepRecords(repo).tdd).toBeUndefined();
  }, 30_000);

  test.each([true, false])(
    "hold and release refuse interactive steps with confirm=%s",
    async (confirm) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(
        repo,
        `default: one\nworkflows:\n  one: { description: A test workflow., steps: [tdd] }\nsteps:\n  tdd: { confirm: ${confirm} }\n`,
      );
      expect(await keylight("step", "release", "tdd")).toMatchObject({
        code: 1,
        stderr: "keylight: demo has no open step named tdd.\n",
      });
      fixture.harness.plan({ tdd: [{ session: [{ hook: "prompt" }, STAYS] }] });
      await keylight("step", "open");
      await eventually(() => state(repo, "tdd")?.is === "working", "tdd to start");
      writeWorkflows(
        repo,
        "default: one\nworkflows:\n  one: { description: A test workflow., steps: [tdd] }\nsteps:\n  tdd: { mode: headless, confirm: false }\n",
      );
      const stderr =
        "keylight: tdd is interactive. Holds apply to autonomous steps.\n" +
        (confirm ? "Next:  keylight step answer --task demo <done | done-stop | open>\n" : "");
      for (const command of ["hold", "release"])
        expect(await keylight("step", command, "tdd")).toMatchObject({ code: 1, stderr });
    },
    30_000,
  );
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
    const stalled = `${STEP} stalled in pane ${PANE}: its session stopped without delivering. The person can carry it on there, or say it is done.\nNext:  keylight step answer --task demo done\n`;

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
      `${STEP} has not started in pane ${PANE}: no hook has reported from its session. Its harness may be asking there, such as to trust the folder or keylight's hooks, or may be slow to start. The wait reports when it starts.\n`,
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
    expect(await wait()).toBe(`${STEP} stopped at a problem: ${problem}.\nNext:  keylight step open --task demo\n`);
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

test("a tell wins the autonomous conclusion lock while the runner is checking evidence", async () => {
  using repo = tempRepo({ tasks: ["demo"] });
  const check = [
    'cd "$KEYLIGHT_TASK_FOLDER"',
    "mkdir delivered 2>/dev/null && exit 0",
    "if mkdir checking 2>/dev/null; then",
    "  for i in $(seq 1 300); do test -f checked && exit 0; sleep 0.05; done",
    "  exit 1",
    "fi",
  ].join("\n");
  using fixture = supervised(
    repo,
    `${PAIR}profiles:\n  default:\n    "*": { harness: codex }\nsteps:\n  ${STEP}:\n    check: |\n      ${check.replaceAll("\n", "\n      ")}\n`,
  );
  const { harness, rex } = fixture;
  const folder = repo.folder("demo");
  harness.plan({
    [STEP]: [
      {
        session: [
          { hook: "prompt" },
          { write: DOCUMENT },
          { run: "keylight step deliver" },
          { hook: "turn-end" },
          STAYS,
        ],
      },
    ],
  });
  await keylight("step", "open");
  await eventually(() => existsSync(join(folder, "checking")), "the automatic evidence check");
  rex.programStatus(PANE, { app: "codex", state: "done" });
  expect((await keylight("step", "tell", STEP, "More work")).code).toBe(0);
  const doc = join(folder, Object.keys(DOCUMENT)[0]!);
  unlinkSync(doc);
  for (const answer of ["done", "done-stop"]) {
    expect((await keylight("step", "answer", answer)).stdout).toContain("fresh completion answer");
  }
  rex.programStatus(PANE, { app: "codex", state: "blocked", kind: "permission" });
  rex.plan([], [{ run: `touch "${folder}/resampled"`, fail: "the Rex server is unreachable" }]);
  writeFileSync(join(folder, "checked"), "");
  await eventually(() => existsSync(join(folder, "resampled")), "the runner to recheck the pane");
  expect(readRecord(repo).tellHistory(STEP)[0]?.state).toBe("waiting");
  expect((await keylight("step", "tell", STEP, "second")).stderr).toContain("permission dialog");
  expect((await keylight("step", "answer", "open")).code).toBe(0);
  expect(stepRecords(repo)[STEP]?.freshAnswer).toBe(true);
  rex.programStatus(PANE, { app: "codex", state: "done" });
  const sent = await eventually(() => harness.launches().find((l) => l.argv[0] === "queue"), "tell submission");
  expect(stepRecords(repo)[STEP]).toMatchObject({ status: "open", freshAnswer: true, pendingTells: true });
  const payload = JSON.stringify({ session_id: "codex-thread", turn_id: "follow-up", prompt: sent.argv.at(-1) });
  recordHook("prompt", payload, harness.launches()[0]!.env);
  recordHook("turn-end", payload, harness.launches()[0]!.env);
  await eventually(() => readRecord(repo).tellHistory(STEP)[0]?.state === "turn ended", "the tell turn");
  expect((await keylight("step", "answer", "done-stop")).stderr).toContain("not finished");
  writeFileSync(doc, "# Complete again\n");
  expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
  await eventually(() => readRecord(repo).isDone(STEP), "the fresh decision");
}, 30_000);
