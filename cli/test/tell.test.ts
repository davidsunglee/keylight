import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordHook } from "../hooks";
import { loadClaudeMod } from "./claude-mod-support";
import { readRecord, statusFacts, stepRecords, writeRecord } from "./run-support";
import { delivers, PAIR, supervised } from "./supervised-support";
import {
  appendEvent,
  atTerminal,
  eventReader,
  eventually,
  keylight,
  scopedEnv,
  spawnKeylight,
  tempRepo,
} from "./support";

const step = "research-questions";
const pane = "block:fake-1";
const profile = "profiles:\n  claude:\n    harness: codex\n";
const tell = (text: string) => keylight("step", "tell", "--task", "demo", "--", step, text);

describe.serial("telling the foreground step", () => {
  test("Claude admission and native turns stay with the claimed opening across a mod reload", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR);
    const { harness } = fixture;
    using _server = scopedEnv({ REX_SERVER: "unix:///another-rex.sock" });
    harness.plan({ [step]: [{ session: [{ awaitCue: "start" }, { hook: "prompt" }, { hook: "turn-end" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    const launch = await eventually(() => harness.launches()[0], "the foreground Claude launch");
    expect(fixture.rex.splits()[0]?.command).toContain("REX_SERVER=unix:///another-rex.sock");
    expect(launch.env.KEYLIGHT_TELL_REX_SERVER).toBe("unix:///another-rex.sock");
    expect(launch.env.REX_SERVER).toBeUndefined();
    expect((await tell("too early")).stderr).toContain("opening prompt");
    harness.cue("start");
    const events = eventReader(repo.folder("demo"), step);
    await eventually(() => events().some((e) => e.event === "turn-end"), "the opening turn");
    const history = () => readRecord(repo).tellHistory(step);
    const directory = launch.env.KEYLIGHT_TELL_DIRECTORY!;
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(directory.startsWith(repo.folder("demo"))).toBe(false);
    const script = {
      state: { status: "busy", waitingFor: "" },
      submits: [] as { text: string; asUser: boolean }[],
      beforeTake: () => {},
      beforeSample: () => {},
      submission: Promise.resolve(),
      drop: "",
      promptId: "plugin-prompt",
      failOnce: new Set(["tell-drop", "tell-end"]),
    };
    using _wrong = await loadClaudeMod(launch, script, { ...launch.env, KEYLIGHT_STEP_LAUNCH: "different" });
    expect((await tell("wrong launch")).stderr).toContain("mod is unavailable");
    using _first = await loadClaudeMod(launch, script);
    const abandoned = join(directory, "answer-aaaa-idle");
    writeFileSync(abandoned, "");
    utimesSync(abandoned, 1, 1);
    await eventually(() => !existsSync(abandoned), "abandoned readiness reply cleanup");
    using _temp = scopedEnv({ TMPDIR: repo.folder("demo") });
    for (const [reason, label] of [
      ["permission prompt", "permission"],
      ["input needed", "question"],
    ] as const) {
      script.state = { status: "waiting", waitingFor: reason! };
      fixture.rex.programStatus(pane, { app: "claude-code", state: "blocked", kind: label });
      expect((await tell("blocked")).stderr).toContain(`${label} dialog`);
    }
    script.state.status = "other";
    expect((await tell("unknown")).stderr).toContain("unknown");
    expect(history()).toHaveLength(0);
    script.state.status = "busy";
    await _first.fire("turn.start", { text: "ordinary input", turnId: "ordinary" });
    const child = { app: "claude-code", state: "working", id: "child" };
    fixture.rex.programStatus(pane, child, { app: "claude-code", state: "blocked", kind: "question" });
    expect((await tell("picker behind aggregate busy")).stderr).toContain("question dialog");
    fixture.rex.programStatus(pane, child, { app: "claude-code", state: "working" });
    for (const [kind, payload] of [
      ["permission", {}],
      ["prompt", { session_id: "cleared" }],
    ] as const) {
      script.beforeSample = () => recordHook(kind, JSON.stringify(payload), launch.env);
      expect((await tell("changed during sampling")).stderr).toContain(
        "research-questions changed. Check its status and try again.",
      );
    }
    script.beforeSample = () => recordHook("tool-end", "{}", launch.env);
    const words = ["First\n  exact line.  ", "--help"];
    for (const word of words) {
      const result = await tell(word);
      expect(result.code, result.stderr).toBe(0);
    }
    script.beforeSample = () => {};
    expect(history().map((t) => t.text)).toEqual(words);
    expect(script.submits).toHaveLength(0);
    script.beforeTake = () => {
      script.state = { status: "waiting", waitingFor: "input needed" };
      fixture.rex.programStatus(pane, { app: "claude-code", state: "blocked", kind: "question" });
    };
    script.state.status = "idle";
    const ref = await eventually(() => history()[0]?.ref, "the runner's claim");
    await eventually(() => script.state.status === "waiting", "the picker after the sample");
    expect(readdirSync(directory)).toContain(`offer-${ref}`);
    _first[Symbol.dispose]();
    using second = await loadClaudeMod(launch, script);
    expect(script.submits).toHaveLength(0);
    script.beforeTake = () => {};
    script.state.status = "idle";
    const submitted = await eventually(() => script.submits[0], "one mod to take the offer");
    const message = `A note from the user for this step [tell ${ref}]:
${words.join("\n\n")}`;
    expect(submitted).toEqual({ text: message, asUser: true });
    const native = (text: string, turnId: string, agentId?: string) =>
      second.fire("turn.start", { text, turnId, agentId });
    const end = (turnId: string, reason: string, agentId?: string) =>
      second.fire("turn.complete", { turnId, reason, agentId });
    await native(message, "child", "subagent");
    await native(`${message} more`, "person");
    await native("ordinary input", "other");
    script.promptId = "composed";
    await native(message, "person");
    script.promptId = "plugin-prompt";
    await native(message, "main");
    await end("person", "answer");
    await end("main", "answer", "subagent");
    await eventually(() => history()[0]?.state === "turn started", "the main turn binding");
    expect(history()[0]?.endedAt).toBeUndefined();
    await second.fire("session.end", { reason: "unload" });
    second[Symbol.dispose]();
    await eventually(() => history()[0]?.state === "turn end uncertain", "the lost observation");
    expect((await keylight("task", "wait")).stdout).toContain(`${ref}/2`);
    using reloaded = await loadClaudeMod(launch, script);
    await reloaded.fire("turn.complete", { turnId: "main", reason: "aborted" });
    await eventually(() => history()[0]?.state === "turn ended", "the observed interruption");
    expect(history()).toMatchObject([
      { turn: "main", outcome: "aborted" },
      { ref, turn: "main" },
    ]);
    expect((await keylight("task", "wait")).stdout).toContain(`${ref} ended`);
    expect(script.submits).toHaveLength(1);
    fixture.rex.programStatus(pane, child, { app: "claude-code", state: "idle" });
    script.state = { status: "waiting", waitingFor: "permission prompt" };
    let refuse!: () => void;
    script.submission = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    script.drop = "refused by Claude";
    expect((await tell("Dropped words")).code).toBe(0);
    await eventually(() => script.submits.length === 2, "foreground free with a background child");
    expect((await tell("Additional instructions")).code).toBe(0);
    await eventually(() => history()[2]?.receipt === "uncertain", "an unacknowledged take");
    refuse();
    await eventually(() => history()[2]?.state === "failed", "a late known drop");
    expect(history()[2]?.problem).toBe(script.drop);
    expect(script.failOnce.size).toBe(0);
    expect(events().some((event) => event.event === "tell-drop" && event.outcome === script.drop)).toBe(true);
  }, 30000);

  test("a readiness reply checks the current delivery after a turn ends or a picker clears", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, `${PAIR}steps:\n  ${step}: { mode: interactive }\n`);
    fixture.harness.plan({ [step]: [{ session: [{ hook: "prompt" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    const launch = await eventually(() => fixture.harness.launches()[0], "the interactive Claude launch");
    const events = eventReader(repo.folder("demo"), step);
    await eventually(() => events().some((e) => e.event === "prompt"), "the opening prompt");
    const { env } = launch;
    const session = env.KEYLIGHT_TELL_SESSION!;
    const hook = (kind: string) =>
      recordHook(kind, JSON.stringify({ session_id: session, notification_type: "permission_prompt" }), env);
    const submits: { text: string; asUser: boolean }[] = [];
    const script = { state: { status: "idle" }, beforeSample: () => hook("turn-end"), submits };
    using mod = await loadClaudeMod(launch, script);
    const words = "After an ordinary turn ends";
    expect((await tell(words)).code).toBe(0);
    const sent = await eventually(() => submits[0], "submission after an ordinary Stop");
    await mod.fire("turn.start", { text: sent.text, turnId: "accepted" });
    await mod.fire("turn.complete", { turnId: "accepted", reason: "answer" });
    hook("prompt");
    appendEvent(repo.folder("demo"), step, {
      event: "delivery",
      session,
      occurrence: env.KEYLIGHT_STEP_OCCURRENCE,
      launch: env.KEYLIGHT_STEP_LAUNCH,
    });
    script.beforeSample = () => hook("turn-end");
    const revision = "Revise the delivered work.";
    expect((await tell(revision)).code).toBe(0);
    expect(readRecord(repo).step(step)?.state?.is).not.toBe("delivered");
    const revisionPrompt = await eventually(() => submits[1], "the revision on the same Claude launch");
    expect(revisionPrompt.text).toEndWith(revision);
    await mod.fire("turn.start", { text: revisionPrompt.text, turnId: "revision" });
    await mod.fire("turn.complete", { turnId: "revision", reason: "answer" });
    await eventually(() => readRecord(repo).tellHistory(step)[1]?.endedAt, "the revision turn to end");
    expect(readRecord(repo).step(step)?.state?.is).not.toBe("delivered");
    appendEvent(repo.folder("demo"), step, {
      event: "delivery",
      session,
      occurrence: env.KEYLIGHT_STEP_OCCURRENCE,
      launch: env.KEYLIGHT_STEP_LAUNCH,
    });
    hook("turn-end");
    await eventually(() => readRecord(repo).step(step)?.state?.is === "delivered", "a fresh delivery");
    script.state.status = "waiting";
    fixture.rex.programStatus(pane, { app: "claude-code", state: "blocked", kind: "permission" });
    expect((await tell("While the picker is open")).stderr).toContain("permission dialog");
    expect(readRecord(repo).step(step)?.state?.is).toBe("delivered");
    expect(
      readRecord(repo)
        .tellHistory(step)
        .map((t) => t.text),
    ).toEqual([words, revision]);
    expect(submits).toHaveLength(2);
  });

  test("replacing the Claude runner after take requires a decision before another submission", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR);
    const { harness, rex } = fixture;
    const opening = { session: [{ hook: "prompt" as const }, { hook: "turn-end" as const }] };
    harness.plan({ [step]: [opening, opening] });
    expect((await keylight("step", "open")).code).toBe(0);
    const launch = await eventually(() => harness.launches()[0], "first launch");
    const originalSubmits: { text: string; asUser: boolean }[] = [];
    using mod = await loadClaudeMod(launch, { state: { status: "idle" }, submits: originalSubmits });
    const events = eventReader(repo.folder("demo"), step);
    await eventually(() => events().some((e) => e.event === "turn-end"), "opening turn");
    expect((await tell("Crash after taking these words")).code).toBe(0);
    const directory = launch.env.KEYLIGHT_TELL_DIRECTORY!;
    await eventually(() => readdirSync(directory).some((file) => file.startsWith("taken-")), "atomic take");
    mod[Symbol.dispose]();
    rex.close(pane);
    await eventually(() => !rex.alive(pane), "runner exit");
    expect((await keylight("step", "open")).code).toBe(0);
    const resumed = await eventually(() => harness.launches()[1], "replacement");
    const submits: { text: string; asUser: boolean }[] = [];
    using _replacement = await loadClaudeMod(resumed, { state: { status: "idle" }, submits });
    expect(resumed.argv).toContain("--resume");
    expect(resumed.env.KEYLIGHT_TELL_DIRECTORY).not.toBe(directory);
    expect(existsSync(directory)).toBe(false);
    const attempt = readRecord(repo).tellHistory(step)[0]!;
    expect((await keylight("task", "wait")).stdout).toContain(`dismiss tell attempt ${attempt.ref}`);
    expect(submits).toHaveLength(0);
    await mod.fire("turn.start", { turnId: "delayed", text: originalSubmits[0]!.text });
    await mod.fire("turn.complete", { turnId: "delayed", reason: "answer" });
    await eventually(
      () => readRecord(repo).tellHistory(step)[0]?.state === "turn ended",
      "original turn after replacement",
    );
  }, 12000);

  async function recoverClaudeReport(recovery: string) {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR);
    using _pane = scopedEnv({ REX_BLOCK: fixture.rex.standIn() });
    using _terminal = atTerminal();
    fixture.harness.plan({
      [step]: [
        {
          session: [
            { hook: "prompt" },
            { hook: "turn-end" },
            { awaitCue: "finish" },
            ...delivers("01-research-questions-demo.md", { awaitCue: "quit" }, { exit: 0 }),
          ],
        },
      ],
    });
    const run = keylight("task", "run", "--supervised", "--until", step);
    const launch = await eventually(() => fixture.harness.launches()[0], "Claude launch");
    const events = eventReader(repo.folder("demo"), step);
    await eventually(() => events().some((e) => e.event === "turn-end"), "the opening turn");
    const script = {
      state: { status: "idle" },
      session: launch.env.KEYLIGHT_TELL_SESSION,
      submits: [],
      failOnce: new Set(["tell-drop"]),
      afterTake() {
        this.session = "other-conversation";
        mod[Symbol.dispose]();
      },
    };
    using mod = await loadClaudeMod(launch, script);
    expect(
      (await spawnKeylight(["step", "tell", step, "--task", "demo", "Keep this in the original conversation"])).code,
    ).toBe(0);
    await eventually(
      () => readRecord(repo).tellHistory(step)[0]?.state === "failed",
      "the changed conversation refusal",
    );
    expect(script.submits).toHaveLength(0);
    expect(script.failOnce.size).toBe(0);
    const ref = readRecord(repo).tellHistory(step)[0]!.ref!;
    const dismiss = (ref: string) => spawnKeylight(["step", "tell", step, "--dismiss", ref, "--task", "demo"]);
    expect((await dismiss(ref)).code).toBe(0);
    const submits: { text: string; asUser: boolean }[] = [];
    const lostReports = new Set(["tell-end"]);
    using healthy = await loadClaudeMod(launch, {
      state: { status: "idle" },
      submits,
      failOnce: lostReports,
    });
    expect((await spawnKeylight(["step", "tell", step, "--task", "demo", "Follow the restored session"])).code).toBe(0);
    const submitted = await eventually(() => submits[0], "the restored mod's submission");
    await eventually(() => events().some((e) => e.event === "tell-prompt"), "the native prompt origin");
    await healthy.fire("turn.start", { turnId: "unobserved-end", text: submitted.text });
    healthy[Symbol.dispose]();
    const waiting = await eventually(() => {
      const tell = readRecord(repo).tellHistory(step)[1];
      return tell?.state === "turn end uncertain" && tell.decisionRef;
    }, "a decision on the lost observer");
    expect(waiting.endsWith("/2")).toBe(true);
    const restored = { state: { status: "other" }, submits };
    using _replacement = recovery === "resend at idle" ? await loadClaudeMod(launch, restored) : undefined;
    const decision = recovery === "dismiss" ? "--dismiss" : "--resend";
    expect((await spawnKeylight(["step", "tell", step, decision, waiting, "--task", "demo"])).code).toBe(0);
    if (recovery === "dismiss") {
      fixture.harness.cue("finish");
      await eventually(() => readRecord(repo).retained, "the dismissed turn's retained session");
    }
    await healthy.fire("turn.complete", { turnId: "unobserved-end", reason: "answer" });
    expect(lostReports.size).toBe(0);
    restored.state.status = "idle";
    await eventually(
      () => readRecord(repo).progress(step).facts().tells[1]?.state === "turn ended",
      `the runner to reconcile the original report after ${recovery}`,
    );
    expect(readRecord(repo).tellHistory(step)[1]?.turnEndDecision?.resendRef).toBeUndefined();
    expect(submits).toHaveLength(1);
    fixture.harness.cue("finish");
    fixture.harness.cue("quit");
    expect((await run).code).toBe(0);
  }

  test.each(["resend at idle", "resend while unavailable", "dismiss"])(
    "recovers the original Claude report after %s",
    recoverClaudeReport,
    30000,
  );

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
      const words = ["First\nline.", "--dismiss=REF"];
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
        expect((await decide("--resend", ref)).stderr).toContain("previous occurrence");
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

    // A tell for a reviewer names the boundary of a review the open step started, and decides nothing.
    writeRecord(repo, { research: { status: "open" } });
    const reviewer = (...args: string[]) => keylight("step", "tell", "--reviewer", "implementation", ...args);
    expect((await reviewer("research", "--dismiss", "aa")).stderr).toContain("optionally with --reviewer BOUNDARY");
    expect((await reviewer("--", "research", "Check it.")).stderr).toContain(
      "research has no review of implementation",
    );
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
    // A sub-agent's tool call names its parent's turn, and carries none of its tells.
    recordHook("tool-end", JSON.stringify({ session_id: "codex-thread", turn_id: "work", agent_id: "helper" }), env);
    status("blocked", "question");
    // Another hook already continued this turn, so its Stop passes no tells.
    recordHook(
      "turn-end",
      JSON.stringify({ session_id: "codex-thread", turn_id: "work", stop_hook_active: true }),
      env,
    );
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
    const stop = recordHook("turn-end", payload, env);
    expect(JSON.parse((stop as { output: string }).output)).toMatchObject({
      decision: "block",
      reason: expect.stringContaining("\nWait for the tell's own Stop\n"),
    });
    await Bun.sleep(200);
    expect(sends()).toHaveLength(1);
  }, 15_000);

  test("a Codex turn interrupted after a mid-turn claim, before acknowledgement, asks the person", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using fixture = supervised(repo, PAIR + profile);
    const { harness, rex } = fixture;
    // An update stamped after the claim, as Codex's idle after an interrupt follows the turn's last activity.
    const native = (state: string) =>
      rex.programStatus(pane, { app: "codex", state, updated_at: new Date(Date.now() + 1000).toISOString() });
    const sends = () => harness.launches().filter((launch) => launch.argv[0] === "queue");
    harness.plan({ [step]: [{ session: [{ hook: "prompt", payload: "prompt" }] }] });
    expect((await keylight("step", "open")).code).toBe(0);
    await eventually(() => stepRecords(repo)[step]?.session?.id, "the first prompt");
    native("working");
    const env = harness.launches()[0]!.env;
    const opening = eventReader(repo.folder("demo"), step)().find((event) => event.event === "prompt")!;
    const turn = (kind: string) =>
      recordHook(kind, JSON.stringify({ session_id: "codex-thread", turn_id: opening.turn, tool_name: "Bash" }), env);
    expect((await tell("Change course.")).code).toBe(0);
    expect(turn("tool-end")).toMatchObject({ output: expect.stringContaining("Change course.") });
    const history = () => readRecord(repo).tellHistory(step);
    expect(history()[0]).toMatchObject({ state: "ack requested" });
    native("idle");
    const lost = await eventually(
      () => (history()[0]?.decisionRef ? history()[0] : undefined),
      "the lost turn",
      20_000,
    );
    expect(lost).toMatchObject({ state: "uncertain", decisionRef: lost.ref });
    expect((await keylight("task", "wait")).stdout).toContain(`tell attempt ${lost.ref} is uncertain`);
    expect(sends()).toHaveLength(0);
  }, 30_000);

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
