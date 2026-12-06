import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, eventReader, recordHook } from "../events";
import { readRecord, statusFacts, stepRecords, writeRecord } from "./run-support";
import { PAIR, supervised } from "./supervised-support";
import { eventually, keylight, scopedEnv, tempRepo } from "./support";

const step = "research-questions";
const pane = "block:fake-1";
const profile = 'profiles:\n  default:\n    "*": { harness: codex }\n';
const tell = (text: string) => keylight("step", "tell", step, "--task", "demo", "--", text);

describe.serial("telling the foreground step", () => {
  test("only the targeted open session can receive a tell", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _fixture = supervised(repo);
    expect((await keylight("step", "tell", step)).stderr).toContain("one quoted instruction");
    expect((await tell(" \n ")).stderr).toContain("needs some text");
    expect((await tell("future")).stderr).toContain(`keylight step note --task demo --step=${step} TEXT`);
    const folder = repo.folder("demo");
    writeFileSync(join(folder, "01-research-questions-demo.md"), "# Done\n");
    expect((await tell("documented")).stderr).toContain("is done and has no recorded session to reopen");
    expect(existsSync(join(folder, ".keylight.json"))).toBe(false);
    writeRecord(repo, { research: { status: "open" } });
    expect((await keylight("step", "tell", "research", "detached")).stderr).toContain("no live supervised runner");
    expect((await keylight("step", "tell", "absent", "unknown")).stderr).toContain("not a step");
    expect((await keylight("step", "tell", "worktree", "hello")).stderr).toContain("code step");
    writeRecord(repo, { [step]: { harness: "codex", session: "thread" } });
    expect((await tell("finished")).stderr).toContain(`keylight step reopen --task demo ${step}`);
  });

  test("groups waiting tells at the foreground boundary and reports each finished turn", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR + profile);
    const { harness, rex } = fixture;
    const folder = repo.folder("demo");
    const status = (state: string, kind?: string) =>
      rex.programStatus(pane, { app: "codex", state, ...(kind && { kind }) });
    const history = () => readRecord(repo).tellHistory(step);
    const sends = () => harness.launches().filter((launch) => launch.argv[0] === "queue");
    harness.plan({ [step]: [{ session: [{ hook: "prompt" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo)[step]?.session?.id, "the working opening");
    const env = harness.launches()[0]!.env;
    const hook = (kind: string, turn: string, prompt?: string) =>
      recordHook(kind, JSON.stringify({ session_id: "codex-thread", turn_id: turn, prompt }), env);

    status("working");
    hook("prompt", "work", "Start a background check and poll it.");
    const words = [" Use this fixture.  ", "Also cover\n\nthe empty case.", "One more instruction."];
    for (const word of words.slice(0, 2)) expect((await tell(word)).code).toBe(0);
    hook("tool-end", "work");
    status("blocked", "question");
    hook("turn-end", "work");
    expect((await tell("while blocked")).stderr).toContain("question dialog");
    await Bun.sleep(200);
    expect(sends()).toHaveLength(0);
    expect(history().map((tell) => tell.state)).toEqual(["waiting", "waiting"]);

    status("idle");
    const first = await eventually(() => sends()[0], "one group to be claimed");
    const [one, two] = history();
    expect(one!.ref).toBe(two!.ref);
    expect(first.argv.at(-1)).toBe(
      `A note from the user for this step [tell ${one!.ref}]:\n${words[0]}\n\n${words[1]}`,
    );
    hook("prompt", "group-1", first.argv.at(-1));
    status("working");
    expect((await tell(words[2]!)).code).toBe(0);
    expect((await keylight("step", "answer", "done")).stdout).toContain("fresh completion answer");
    hook("prompt", "person", "Check on the background work.");
    hook("turn-end", "group-1");
    status("idle");
    const report = await eventually(() => history()[0]?.endedAt, "the first tell turn to end");
    expect(history()[1]!.endedAt).toBe(report);
    const firstWait = (await keylight("task", "wait")).stdout;
    for (const id of [one!.ref, one!.id, two!.id]) expect(firstWait).toContain(id!);
    expect(firstWait).not.toContain("fresh completion decision");
    await Bun.sleep(200);
    expect(sends()).toHaveLength(1);
    expect(history()[2]!.state).toBe("waiting");

    appendEvent(folder, step, {
      event: "turn-end",
      session: "codex-thread",
      turn: "person",
      background: 1,
      launch: env.KEYLIGHT_STEP_LAUNCH,
      occurrence: env.KEYLIGHT_STEP_OCCURRENCE,
    });
    const second = await eventually(() => sends()[1], "the next group while background work remains");
    const last = history()[2]!;
    expect(last.ref).not.toBe(one!.ref);
    expect(second.argv.at(-1)).toBe(`A note from the user for this step [tell ${last.ref}]:\n${words[2]}`);
    hook("prompt", "group-2", second.argv.at(-1));
    hook("turn-end", "group-2");
    await eventually(() => history()[2]?.endedAt, "the second tell turn to end");
    const secondWait = (await keylight("task", "wait")).stdout;
    expect(secondWait).toContain(last.id);
    expect(secondWait).toContain(last.ref!);
    expect(secondWait).toContain("fresh completion decision");
    expect(secondWait).toContain("keylight step answer --task demo");
    expect(stepRecords(repo)[step]).toMatchObject({ status: "open", freshAnswer: true });
    expect((await statusFacts()).steps[0].tells.map((tell: { text: string }) => tell.text)).toEqual(words);
    using _replacement = scopedEnv({ REX_BLOCK: "block:new-supervisor" });
    readRecord(repo).recordSupervisor("block:new-supervisor", () => null);
    const nextWait = (await keylight("task", "wait")).stdout;
    expect(nextWait).toContain("fresh completion decision");
    expect(nextWait).not.toContain(last.ref!);
  }, 30_000);

  test("fresh native idle after an interrupted ordinary turn allows submission and cannot finish a tell", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR + profile);
    const { harness, rex } = fixture;
    const events = eventReader(repo.folder("demo"), step);
    const native = (state: string, at: string) => rex.programStatus(pane, { app: "codex", state, updated_at: at });
    const sends = () => harness.launches().filter((launch) => launch.argv[0] === "queue");
    harness.plan({ [step]: [{ session: [{ hook: "prompt", payload: "prompt" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo)[step]?.session?.id, "the first prompt");
    const prompt = events().find((event) => event.event === "prompt")!;
    native("idle", new Date(Date.parse(prompt.at) - 1).toISOString());
    expect((await tell("After the interruption")).code).toBe(0);
    await Bun.sleep(200);
    expect(sends()).toHaveLength(0);
    native("idle", new Date().toISOString());
    const first = await eventually(() => sends()[0], "a fresh native idle update without a Stop");
    const env = harness.launches()[0]!.env;
    const payload = JSON.stringify({
      session_id: "codex-thread",
      turn_id: "interrupted-tell",
      prompt: first.argv.at(-1),
    });
    recordHook("prompt", payload, env);
    await eventually(() => readRecord(repo).tellHistory(step)[0]?.turn, "the native tell turn to start");
    native("idle", new Date().toISOString());
    expect((await tell("Wait for the tell's own Stop")).code).toBe(0);
    await Bun.sleep(200);
    expect(sends()).toHaveLength(1);
    expect(
      readRecord(repo)
        .tellHistory(step)
        .map((t) => t.state),
    ).toEqual(["turn started", "waiting"]);
    recordHook("turn-end", payload, env);
    await eventually(() => sends()[1], "the queued tell after the matched Stop");
  }, 15_000);

  test("checks the native dialog, startup and foreground turn before recording the exact words", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR + profile);
    const { harness, rex } = fixture;
    harness.plan({ [step]: [{ session: [{ awaitCue: "start" }, { hook: "prompt" }, { hook: "turn-end" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => harness.launches().length > 0, "the harness to launch");
    const env = harness.launches()[0]!.env;
    const records = () => readRecord(repo).tellHistory(step);
    const events = eventReader(repo.folder("demo"), step);
    const status = (state: string, kind?: string) =>
      rex.programStatus(
        pane,
        { app: "keylight", state: "blocked", kind: "question" },
        { app: "codex", state, ...(kind && { kind }) },
      );
    status("idle");
    expect((await tell("startup")).stderr).toContain("opening prompt");
    harness.cue("start");
    await eventually(
      () => !!stepRecords(repo)[step]?.session?.id && events().some((e) => e.event === "turn-end"),
      "the first turn",
    );
    for (const kind of ["question", "permission"]) {
      status("blocked", kind);
      expect((await tell("blocked")).stderr).toContain(`${kind} dialog`);
    }
    rex.programStatus(pane, { app: "keylight", state: "blocked" });
    expect((await tell("unknown")).stderr).toContain("unknown");
    expect(records()).toEqual([]);
    status("done");
    const words = "--keep leading dash\n\n  and indentation  ";
    const session = "codex-thread";
    const hook = (kind: string, turn: string, prompt?: string, launch = env.KEYLIGHT_STEP_LAUNCH) =>
      recordHook(kind, JSON.stringify({ session_id: session, turn_id: turn, prompt }), {
        ...env,
        KEYLIGHT_STEP_LAUNCH: launch,
      });
    for (let n = 0; n < 2; n++) {
      expect((await tell(words)).code).toBe(0);
      const attempt = await eventually(() => records()[n]?.state === "queued" && records()[n]!, "the queue receipt");
      expect(attempt).toMatchObject({ text: words, at: expect.any(String), occurrence: env.KEYLIGHT_STEP_OCCURRENCE });
      const message = `A note from the user for this step [tell ${attempt.ref}]:\n${words}`;
      expect(harness.launches().filter((l) => l.argv[0] === "queue")[n]?.argv).toEqual([
        "queue",
        "--thread",
        session,
        "--message",
        message,
      ]);
      hook("prompt", "quoted", `Please quote ${message}`);
      hook("prompt", "edited", `${message}!`);
      hook("prompt", "old", message, "different-launch");
      hook("turn-end", "old", undefined, "different-launch");
      hook("turn-end", "unrelated");
      expect(events().filter((e) => e.event === "prompt" && e.by === "harness")).toHaveLength(n);
      hook("prompt", `tell-${n}`, message);
      hook("prompt", "person", "interleaved words");
      hook("turn-end", "person");
      hook("turn-end", `tell-${n}`, undefined, "different-launch");
      await eventually(() => records()[n]?.state === "turn started", "the matched prompt with its end still missing");
      expect(stepRecords(repo)[step]?.pendingTells).toBe(true);
      if (n === 0) {
        expect((await keylight("step", "hold", step)).code).toBe(0);
        expect((await keylight("step", "release", step)).code).toBe(0);
        expect(stepRecords(repo)[step]?.pendingTells).toBe(true);
      }
      hook("turn-end", `tell-${n}`);
      await eventually(() => records()[n]?.state === "turn ended", "the matching stop");
    }
    expect(records()[0]!.ref).not.toBe(records()[1]!.ref);
    expect(stepRecords(repo)[step]?.heldAt).toBeUndefined();
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "# Done\n");
    expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
    await eventually(() => readRecord(repo).isDone(step), "the person to finish the step");
    expect((await statusFacts()).steps[0].tells).toHaveLength(2);
    expect((await tell("finished")).stderr).toContain(`keylight step reopen --task demo ${step}`);
    expect((await keylight("step", "reopen", step)).code).toBe(0);
    expect((await statusFacts()).steps[0].tells.map((t: { text: string }) => t.text)).toEqual([words, words]);
  }, 30_000);
});
