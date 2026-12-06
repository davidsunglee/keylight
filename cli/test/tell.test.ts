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
  for (const interrupted of ["waiting", "claimed", "started"] as const) {
    test(`replacement reconciles a ${interrupted} group before submitting or asking the person`, async () => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, PAIR + profile);
      const { harness, rex } = fixture;
      const opening = { session: [{ hook: "prompt" as const }, { hook: "turn-end" as const }] };
      harness.plan({
        [step]: [opening, opening, opening],
        queue: interrupted === "claimed" ? [{ session: [{ awaitCue: "lost-receipt" }] }] : [],
      });
      const history = () => readRecord(repo).tellHistory(step);
      const sends = () => harness.launches().filter((launch) => launch.argv[0] === "queue");
      const launches = () => harness.launches().filter((launch) => launch.argv[0] !== "queue");
      const events = eventReader(repo.folder("demo"), step);
      const replace = async (index: number) => {
        const old = `block:fake-${index}`;
        rex.close(old);
        await eventually(() => !rex.alive(old), "the pane to close");
        expect((await keylight("step", "open")).code).toBe(0);
        await eventually(() => {
          const launch = launches()[index]?.env.KEYLIGHT_STEP_LAUNCH;
          return launch && events().some((event) => event.launch === launch && event.event === "turn-end");
        }, "the replacement opening");
      };
      const status = (index: number, state: string) =>
        rex.programStatus(`block:fake-${index}`, { app: "codex", state });
      const hook = (kind: string, index: number, turn: string, prompt?: string) =>
        recordHook(kind, JSON.stringify({ session_id: "codex-thread", turn_id: turn, prompt }), launches()[index]!.env);
      const decide = (action: string, ref: string) => keylight("step", "tell", "--task", "demo", step, action, ref);
      expect((await keylight("step", "open")).code).toBe(0);
      await eventually(
        () => stepRecords(repo)[step]?.session?.id && events().some((e) => e.event === "turn-end"),
        "the opening",
      );
      status(1, "working");
      const words = ["First\nline.", "Then the second."];
      for (const word of words) expect((await tell(word)).code).toBe(0);
      if (interrupted !== "waiting") {
        status(1, "idle");
        const send = await eventually(() => sends()[0], "the claimed group");
        if (interrupted === "started") {
          hook("prompt", 0, "original", send.argv.at(-1));
          await eventually(() => history()[0]?.turn === "original", "the matched start");
          expect((await keylight("step", "hold", step)).code).toBe(0);
          expect((await keylight("step", "answer", "done-stop")).stdout).toContain("fresh completion");
        }
      }
      await replace(1);
      status(2, "idle");
      if (interrupted === "waiting") {
        const send = await eventually(() => sends()[0], "the replacement to claim the waiting tells");
        const ref = history()[0]!.ref!;
        hook("prompt", 1, "recovered", send.argv.at(-1));
        hook("turn-end", 1, "recovered");
        await eventually(() => history()[0]?.endedAt, "the matched end before any wait");
        await replace(2);
        expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
        expect(sends()).toHaveLength(1);
        return;
      }
      const [one, two] = history();
      const ref = one!.ref!;
      expect(two!.ref).toBe(ref);
      const uncertain = (await keylight("task", "wait")).stdout;
      for (const word of [ref, one!.id, two!.id, ...words, "uncertain"]) expect(uncertain).toContain(word);
      expect(sends()).toHaveLength(1);
      if (interrupted === "started") {
        expect(history()[0]).toMatchObject({ turn: "original", state: "turn end uncertain" });
        const qualified = `${ref}/2`;
        expect(uncertain).toContain(qualified);
        const dismissed = await decide("--dismiss", qualified);
        expect(dismissed.stdout).toContain(`Dismissed tell attempt ${ref}`);
        expect((await decide("--dismiss", qualified)).stdout).toBe(dismissed.stdout);
        expect((await decide("--resend", qualified)).stderr).toContain("already has a dismiss decision");
        expect(stepRecords(repo)[step]?.heldAt).toBeTruthy();
        expect(stepRecords(repo)[step]?.pendingTells).toBeUndefined();
        const fresh = (await keylight("task", "wait")).stdout;
        expect(fresh).toContain("fresh completion decision");
        expect(fresh).not.toContain(`${ref} ended`);
        writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "# Done\n");
        expect((await keylight("step", "answer", "done-stop")).code).toBe(0);
        await eventually(() => readRecord(repo).isDone(step), "the dismissed opening to finish");
        expect((await decide("--resend", ref)).stderr).toContain("previous opening");
        hook("turn-end", 0, "original");
        expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
        expect((await statusFacts()).steps[0].tells[0]).toMatchObject({
          state: "turn ended",
          turnEndDecision: { action: "dismiss" },
        });
        expect(sends()).toHaveLength(1);
        return;
      }
      status(2, "working");
      expect((await tell("Keep me for the next group.")).code).toBe(0);
      const authorized = await decide("--resend", ref);
      expect(authorized.stdout).toContain(`Authorized resending tell attempt ${ref}`);
      expect((await decide("--resend", ref)).stdout).toBe(authorized.stdout);
      expect((await decide("--dismiss", ref)).stderr).toContain("already has a resend decision");
      status(2, "idle");
      const retry = await eventually(() => sends()[1], "the authorized resend");
      const resent = history()[0]!.ref!;
      expect(resent).not.toBe(ref);
      expect(retry.argv.at(-1)).toBe(`A note from the user for this step [tell ${resent}]:\n${words.join("\n\n")}`);
      expect(history()[2]!.state).toBe("waiting");
      hook("prompt", 0, "original", sends()[0]!.argv.at(-1));
      hook("turn-end", 0, "original");
      expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
      expect(history()[0]!.attempts).toMatchObject([
        { ref, turn: "original", decision: { action: "resend", resendRef: resent } },
        { ref: resent },
      ]);
      expect(stepRecords(repo)[step]?.activeAttempt).toBe(resent);
      hook("prompt", 1, "retry", retry.argv.at(-1));
      hook("turn-end", 1, "retry");
      expect((await keylight("task", "wait")).stdout).toContain(`${resent} ended`);
      expect((await decide("--resend", ref)).stdout).toBe(authorized.stdout);
      await eventually(() => sends()[2], "the tell accepted later to be claimed separately");
      expect(sends()).toHaveLength(3);
    }, 30_000);
  }

  test.each(["original delivered", "original exited", "replacement exited", "replacement fails after resend"] as const)(
    "a recovered runner handles a resend around the session's exit: %s",
    async (recovery) => {
      using repo = tempRepo({ tasks: ["demo"] });
      using fixture = supervised(repo, `${PAIR}${profile}steps:\n  ${step}: { mode: interactive }\n`);
      const { harness, rex } = fixture;
      const replaced = recovery.startsWith("replacement");
      harness.plan({
        [step]: [
          {
            session: [
              { hook: "prompt" },
              { awaitCue: "deliver" },
              { write: { "01-research-questions-demo.md": "# Done" } },
              { run: "keylight step deliver" },
              { hook: "turn-end" },
              ...(recovery === "original exited" ? [{ exit: 0 }] : []),
            ],
          },
          ...(recovery === "replacement exited" ? [{ session: [{ exit: 0 }] }] : []),
          ...(recovery === "replacement fails after resend"
            ? [{ session: [{ hook: "prompt" as const }, { awaitCue: "fail" }, { exit: 7 }] }]
            : []),
          { session: [{ hook: "prompt" }, { hook: "turn-end" }] },
        ],
      });
      const events = eventReader(repo.folder("demo"), step);
      const sessions = () => harness.launches().filter((l) => l.argv[0] !== "queue");
      const sends = () => harness.launches().filter((l) => l.argv[0] === "queue");
      const words = "Keep the new case.";
      expect((await keylight("step", "open")).code).toBe(0);
      await eventually(() => stepRecords(repo)[step]?.session?.id, "the opening prompt");
      rex.programStatus(pane, { app: "codex", state: "idle", updated_at: new Date().toISOString() });
      expect((await tell(words)).code).toBe(0);
      await eventually(() => sends()[0], "the original submission");
      const ref = await eventually(() => readRecord(repo).tellHistory(step)[0]?.ref, "the recorded claim");
      if (!replaced) {
        harness.cue("deliver");
        await eventually(() => stepRecords(repo)[step]?.state?.is === "delivered", "the earlier turn's delivery");
      }
      if (recovery === "original exited")
        await eventually(() => events().some((event) => event.event === "exit"), "the recorded exit");
      rex.close(pane);
      await eventually(() => !rex.alive(pane), "the runner to die");
      expect((await keylight("step", "open")).code).toBe(0);
      expect((await keylight("task", "wait")).stdout).toContain(`dismiss tell attempt ${ref}.`);
      if (recovery === "replacement exited")
        await eventually(() => stepRecords(repo)[step]?.state?.is === "delivered", "the replacement's clean exit");
      if (recovery === "replacement fails after resend")
        await eventually(() => {
          const launch = sessions()[1]?.env.KEYLIGHT_STEP_LAUNCH;
          return launch && events().some((event) => event.launch === launch && event.event === "prompt");
        }, "the replacement's working turn");
      const beforeResend = replaced ? 2 : 1;
      expect(sessions()).toHaveLength(beforeResend);
      const nextPane = "block:fake-2";
      expect((await keylight("step", "tell", step, "--resend", ref)).code).toBe(0);
      if (recovery === "replacement fails after resend") {
        harness.cue("fail");
        await eventually(() => stepRecords(repo)[step]?.state?.is === "problem", "the replacement's recorded failure");
        expect((await keylight("task", "wait")).stdout).toContain("the session exited with status 7");
        expect(sessions()).toHaveLength(2);
        expect(sends()).toHaveLength(1);
        return;
      }
      await eventually(() => {
        const launch = sessions()[beforeResend]?.env.KEYLIGHT_STEP_LAUNCH;
        return launch && events().some((event) => event.launch === launch && event.event === "turn-end");
      }, "the resumed session's opening turn");
      rex.programStatus(nextPane, { app: "codex", state: "idle" });
      const retry = await eventually(() => sends()[1], "the authorized resend");
      const newRef = readRecord(repo).tellHistory(step)[0]?.ref;
      expect(newRef).not.toBe(ref);
      expect(retry.argv.at(-1)).toBe(`A note from the user for this step [tell ${newRef}]:\n${words}`);
    },
    30_000,
  );

  test("only the targeted open session can receive a tell", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _fixture = supervised(repo);
    expect((await keylight("step", "tell", step)).stderr).toContain("one quoted instruction");
    for (const options of [
      ["--resend", "aa", "--dismiss", "bb"],
      ["--resend", "aa", "new text"],
    ]) {
      expect((await keylight("step", "tell", step, ...options)).stderr).toContain("one quoted instruction");
    }
    for (const flag of ["--resend", "--dismiss"])
      expect((await keylight("step", "tell", step, flag, "aa", `${flag}=bb`)).stderr).toContain("only once");
    expect((await keylight("step", "tell", step, "--dismiss", "aa")).stderr).toContain("No tell attempt aa");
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
