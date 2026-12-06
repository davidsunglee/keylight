import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventReader, recordHook } from "../events";
import { readRecord, statusFacts, stepRecords, writeRecord } from "./run-support";
import { PAIR, supervised } from "./supervised-support";
import { eventually, keylight, tempRepo } from "./support";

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
    status("working");
    expect((await tell("working")).stderr).toContain("working");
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
