// The question `keylight task run` asks when an interactive session ends, and the note it can carry to the next one.

import { describe, expect, test } from "bun:test";
import type { Launch } from "./fakes/harness";
import {
  banners,
  documents,
  done,
  notesOf,
  plain,
  readRecord,
  statusFacts,
  stepOf,
  valueAfter,
  writeRecord,
  writeWorkflows,
} from "./run-support";
import { atTerminal, claudeSessionSettings, fakeHarness, keylight, type TempRepo, tempRepo } from "./support";

describe.serial("an interactive step at a terminal", () => {
  const PROCEED = ["Yes, proceed to the structure outline", "Yes, stop for now"];
  const WITH_NOTE = [...PROCEED, "Yes, send a note to the next session", "No"];

  function setUp(repo: TempRepo) {
    writeRecord(repo, done("research-questions", "research"));
  }

  test("Enter or 1 counts the step done and starts the next; the last step asks only yes or no", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
      "structure-outline": [{ write: { "04-structure-outline-demo.md": "" } }],
    });
    using terminal = atTerminal(["", "1"]);

    const result = await keylight("task", "run", "--until", "structure-outline");
    expect(result.code).toBe(0);
    expect(terminal.questions).toEqual(["Is the technical design complete?", "Is the structure outline complete?"]);
    expect(terminal.menus).toEqual([WITH_NOTE, ["Yes", "No"]]);
    expect(harness.launches().map(stepOf)).toEqual(["tdd", "structure-outline"]);
    expect(harness.launches()[1]?.argv.at(-1)).toBe("Run the `kl:create-structure-outline` skill.");
    expect(plain(result.stdout)).toEndWith("\n\nStopped after structure-outline.\n");
    expect(readRecord(repo).step("structure-outline")?.status).toBe("done");
  });

  test("2 counts the step done and stops before the next", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using _terminal = atTerminal(["2"]);

    const result = await keylight("task", "run");
    expect(result.code).toBe(0);
    expect(plain(result.stdout)).toEndWith("\nStopped before structure-outline.\nNext:  keylight task run\n");
    expect(harness.launches().map(stepOf)).toEqual(["tdd"]);
    expect(readRecord(repo).step("tdd")?.status).toBe("done");
  });

  test("No or ended input leaves the step open, and the next run resumes its session", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }, {}] });
    using _terminal = atTerminal(["4", null, "2"]);

    const open = await keylight("task", "run");
    expect(open.code).toBe(0);
    expect(plain(open.stdout)).toEndWith("\ntdd is left open.\nNext:  keylight task run\n");
    const id = valueAfter(harness.launches()[0] as Launch, "--session-id");
    expect(readRecord(repo).step("tdd")).toMatchObject({ status: "open", session: { harness: "claude", id: id } });

    const resumed = await keylight("task", "run");
    expect(banners(resumed.stdout)).toEqual(["▸ tdd  claude · fable · high · interactive · resuming"]);
    const resume = [
      "--resume",
      id,
      ...claudeSessionSettings(repo.folder("demo")),
      "--model",
      "fable",
      "--effort",
      "high",
    ];
    expect(harness.launches()[1]?.argv).toEqual(resume);
    expect(readRecord(repo).step("tdd")?.status).toBe("open");

    await keylight("task", "run");
    expect(harness.launches()[2]?.argv).toEqual(resume);
    expect(readRecord(repo).step("tdd")).toMatchObject({ status: "done", session: { id: id } });
  });

  test("anything that is not one of the numbers is asked about again", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using terminal = atTerminal(["y", "5", "0", "2"]);

    const result = await keylight("task", "run");
    expect(result.code).toBe(0);
    expect(terminal.questions).toHaveLength(4);
    expect(result.stdout.split("\nType a number from 1 to 4.\n")).toHaveLength(4);
    expect(readRecord(repo).step("tdd")?.status).toBe("done");
  });

  test("a step without a title is asked about by its name", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeWorkflows(
      repo,
      "workflows:\n  design: { description: A test workflow., steps: [first, second] }\nsteps:\n" +
        '  first: { skill: "kl:keylight", mode: interactive }\n' +
        '  second: { skill: "kl:keylight", mode: interactive }\n',
    );
    using terminal = atTerminal(["2"]);

    expect((await keylight("task", "run")).code).toBe(0);
    expect(terminal.questions).toEqual(["Is first complete?"]);
    expect(terminal.menus[0]?.[0]).toBe("Yes, proceed to second");
    expect(harness.launches().map(stepOf)).toEqual(["first"]);
  });

  test("a step with confirm: false continues without asking", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    writeWorkflows(repo, "steps:\n  tdd: { confirm: false }\n");
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using terminal = atTerminal([]);

    expect((await keylight("task", "run", "--until", "tdd")).code).toBe(0);
    expect(terminal.questions).toEqual([]);
    expect(readRecord(repo).step("tdd")?.status).toBe("done");
  });
});

describe.serial("an interactive step away from a terminal", () => {
  test("does not start: no session, no document, and the record as it was", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, done("research-questions", "research"));
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });

    const result = await keylight("task", "run");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "\nkeylight: tdd is not finished: it is interactive, and there is no terminal for its session.\n" +
        "Next:  keylight task run\n",
    );
    expect(harness.launches()).toEqual([]);
    expect(readRecord(repo).step("tdd")).toBeUndefined();
  });

  test("a terminal on one side only is not enough, and --dry-run still prints the command", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, done("research-questions", "research"));
    Object.assign(process.stdin, { isTTY: true });
    try {
      expect((await keylight("task", "run")).code).toBe(1);
    } finally {
      Object.assign(process.stdin, { isTTY: false });
    }
    expect(harness.launches()).toEqual([]);

    const dry = await keylight("task", "run", "--dry-run", "--until", "tdd");
    expect(dry.code).toBe(0);
    expect(banners(dry.stdout)).toEqual(["▸ tdd  claude · fable · high · interactive"]);
  });
});

describe.serial("a note for the next step", () => {
  const NOTE = "A note from the user for this step: ";

  function setUp(repo: TempRepo) {
    writeRecord(repo, done("research-questions", "research"));
  }

  test("3 asks for a note, counts the step done and opens the next session with it, which takes it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
      "structure-outline": [{ write: { "04-structure-outline-demo.md": "" } }],
    });
    using terminal = atTerminal(["3", "No mocks in phase one", ""]);

    const result = await keylight("task", "run", "--until", "structure-outline");
    expect(result.code).toBe(0);
    expect(terminal.questions).toEqual([
      "Is the technical design complete?",
      "Note for the structure outline",
      "Is the structure outline complete?",
    ]);
    expect(harness.launches()[1]?.argv.at(-1)).toBe(
      `Run the \`kl:create-structure-outline\` skill.\n\n${NOTE}No mocks in phase one`,
    );
    expect(plain(result.stdout)).toContain(
      "\n▸ structure-outline  codex · gpt-6.2-sol · high · interactive\n  note: No mocks in phase one\n",
    );
    expect(notesOf(repo)).toEqual({});
    expect(readRecord(repo).step("tdd")?.status).toBe("done");
  });

  test("a note skips a code step, waits for the session after it, and shows in status until a session takes it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, done("research-questions", "research", "tdd"));
    harness.plan({ "structure-outline": [{ write: { "04-structure-outline-demo.md": "" } }] });
    using terminal = atTerminal(["3", "Run the review on every phase"]);

    expect((await keylight("task", "run", "--until", "worktree")).code).toBe(0);
    expect(terminal.menus[0]?.[0]).toBe("Yes, proceed to the worktree");
    expect(terminal.questions[1]).toBe("Note for the implementation");
    expect(notesOf(repo)).toEqual({ "implement-outline": ["Run the review on every phase"] });
    const stepFacts = async () => (await statusFacts()).steps.at(-2);
    expect(await stepFacts()).toEqual({
      step: "implement-outline",
      status: "not started",
      launch: "claude · opus · high · interactive",
      notes: ["Run the review on every phase"],
    });

    readRecord(repo).openStep("implement-outline", { harness: "claude" }, { taken: ["Run the review on every phase"] });
    expect(await stepFacts()).toEqual({
      step: "implement-outline",
      status: "open",
      document: "04-structure-outline-demo.md",
    });
  });

  test("an empty note returns to the question, and input that ends there leaves the step open", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    setUp(repo);
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }, {}] });
    using terminal = atTerminal(["3", "", "3", null, "2"]);

    expect(plain((await keylight("task", "run")).stdout)).toEndWith("\ntdd is left open.\nNext:  keylight task run\n");
    expect(terminal.questions).toEqual([
      "Is the technical design complete?",
      "Note for the structure outline",
      "Is the technical design complete?",
      "Note for the structure outline",
    ]);
    expect(plain((await keylight("task", "run")).stdout)).toEndWith(
      "\nStopped before structure-outline.\nNext:  keylight task run\n",
    );
    expect(notesOf(repo)).toEqual({});
  });

  test("a note for a step that continues its session is the resumed session's first message", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, {
      ...done("research-questions", "research"),
      "structure-outline": { status: "open", harness: "codex", session: "outline-session" },
    });
    harness.plan({
      tdd: [{ write: { "03-tdd-demo.md": "" } }],
      "structure-outline": [{ write: { "04-structure-outline-demo.md": "" } }],
    });
    using terminal = atTerminal(["3", "Keep phases small", "1"]);

    expect((await keylight("task", "run", "--until", "structure-outline")).code).toBe(0);
    expect(terminal.menus[0]?.[2]).toBe("Yes, send a note to the next session");
    expect(harness.launches()[1]?.argv[0]).toBe("resume");
    expect(harness.launches()[1]?.argv.slice(-2)).toEqual(["outline-session", `${NOTE}Keep phases small`]);
    expect(notesOf(repo)).toEqual({});
  });

  test("--note reaches the first session of the run, and a dry run keeps nothing", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    using _terminal = atTerminal(["", "", "", ""]);
    setUp(repo);
    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });

    const dry = await keylight("task", "run", "--note", "Use the retry design", "--until", "tdd", "--dry-run");
    expect(dry.stdout).toContain(`${NOTE}Use the retry design`);
    expect(notesOf(repo)).toEqual({});

    expect((await keylight("task", "run", "--note", "Use the retry design", "--until", "tdd")).code).toBe(0);
    expect(harness.launches()[0]?.argv[0]).toBe(`/kl:create-tdd\n\n${NOTE}Use the retry design`);
    expect(notesOf(repo)).toEqual({});
  });

  test("--note reaches a session the run resumes, and is refused when the run has no session step", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    writeRecord(repo, {
      ...done("research-questions", "research"),
      tdd: { status: "open", harness: "claude", session: "tdd-session" },
    });
    expect(
      await keylight("task", "run", "--note", "Mind the cache", "--from", "worktree", "--until", "worktree"),
    ).toEqual({
      code: 1,
      stdout: documents(repo),
      stderr: "keylight: --note needs a step that starts a session, and this run has none\n",
    });
    expect(notesOf(repo)).toEqual({});

    harness.plan({ tdd: [{ write: { "03-tdd-demo.md": "" } }] });
    using _terminal = atTerminal(["1"]);
    expect((await keylight("task", "run", "--note", "Mind the cache", "--until", "tdd")).code).toBe(0);
    expect(harness.launches()[0]?.argv).toEqual([
      "--resume",
      "tdd-session",
      `${NOTE}Mind the cache`,
      ...claudeSessionSettings(repo.folder("demo")),
      "--model",
      "fable",
      "--effort",
      "high",
    ]);
  });
});
