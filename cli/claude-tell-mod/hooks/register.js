async function observe($, kind, payload) {
  const result = await $.process.run(["keylight", "step", "event", kind], { stdin: JSON.stringify(payload) });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

async function reportOutcome($, runtime, kind, payload, key) {
  const path = `${runtime.directory}/report-${kind}-${encodeURIComponent(key)}`;
  const report = JSON.stringify({ kind, payload });
  try {
    if (await $.fs.exists(runtime.directory)) {
      await $.fs.write(`${path}.part`, report);
      await $.fs.rename(`${path}.part`, path);
    }
  } catch {
    // The original hooks may outlive their runner and its launch directory.
  }
  runtime.reports.set(path, { kind, payload });
  await sendReport($, runtime, path);
}

async function sendReport($, runtime, path) {
  if (runtime.pending.has(path)) return;
  runtime.pending.add(path);
  try {
    const report = runtime.reports.get(path);
    await observe($, report.kind, report.payload);
    runtime.reports.delete(path);
    if (await $.fs.exists(path)) await $.fs.remove(path);
  } catch {
    // The next tick retries the same observation without repeating the submission.
  } finally {
    runtime.pending.delete(path);
  }
}

async function readiness($, runtime, pane) {
  const { state } = await $.session.info();
  if (state?.status === "waiting" || state?.status === "busy")
    return observe($, "tell-readiness", { pane, session_id: runtime.session, foreground_turn: runtime.turn });
  return state?.status === "idle" ? "idle" : "unknown";
}

async function check($, runtime, name) {
  const { directory, launch, occurrence } = runtime;
  const path = `${directory}/${name}`;
  const offer = JSON.parse(await $.fs.read(path));
  if (offer.launch !== launch || offer.occurrence !== occurrence || offer.session !== (await $.session.id())) return;
  const watched = offer.observingTurn;
  const state = watched
    ? runtime.turns.has(watched) || runtime.turn === watched || runtime.prompt === watched
      ? "working"
      : "unknown"
    : await readiness($, runtime, offer.pane);
  if (name.startsWith("ask-")) {
    if (offer.session === (await $.session.id()))
      await $.fs.rename(path, `${directory}/answer-${name.slice(4)}-${state}`);
    return;
  }
  if (state !== "idle") return;
  const taken = `${directory}/taken-${offer.ref}`;
  await $.fs.rename(path, taken);
  const result =
    offer.session === (await $.session.id())
      ? await $.prompt.submit({ text: offer.message, asUser: true })
      : { drop: "the foreground Claude conversation changed before submission" };
  if (result.drop !== undefined) {
    await reportOutcome(
      $,
      runtime,
      "tell-drop",
      { session_id: offer.session, prompt: offer.message, outcome: result.drop },
      offer.ref,
    );
    if (await $.fs.exists(taken)) await $.fs.remove(taken);
  }
}

async function service($, runtime, name) {
  runtime.pending.add(name);
  try {
    await check($, runtime, name);
  } catch {
    // Another instance or the caller can retire a file during the exchange.
  } finally {
    runtime.pending.delete(name);
  }
}

async function tick($, runtime) {
  if (runtime.ticking) return;
  runtime.ticking = true;
  try {
    for (const path of runtime.reports.keys()) void sendReport($, runtime, path);
    for (const entry of await $.fs.list(runtime.directory)) {
      if (/^(?:ask|answer)-[a-z0-9-]+$/.test(entry.name) && Date.now() - entry.mtimeMs > 5000) {
        await $.fs.remove(`${runtime.directory}/${entry.name}`);
        continue;
      }
      if (!/^(ask|offer)-[a-f0-9-]+$/.test(entry.name) || runtime.pending.has(entry.name)) continue;
      void service($, runtime, entry.name);
    }
  } catch {
    // The runner can remove its directory before the mod's last tick.
  } finally {
    runtime.ticking = false;
  }
}

/** Forgets the foreground turn once it has ended, unless another started meanwhile. */
function leaveTurn(runtime, turnId) {
  if (runtime.turn !== undefined && runtime.turn !== turnId) return;
  runtime.turn = null;
  runtime.prompt = null;
}

export function register(on) {
  const runtime = { pending: new Set(), reports: new Map() };
  on("session.start", async ($, event, next) => {
    runtime.directory = await $.env.get("KEYLIGHT_TELL_DIRECTORY");
    if (runtime.directory) {
      runtime.launch = await $.env.get("KEYLIGHT_STEP_LAUNCH");
      runtime.occurrence = await $.env.get("KEYLIGHT_STEP_OCCURRENCE");
      runtime.session = await $.env.get("KEYLIGHT_TELL_SESSION");
      runtime.turns = new Set(JSON.parse(await observe($, "tell-gap", { session_id: runtime.session })));
      $.clock.every(250, () => tick($, runtime));
      await tick($, runtime);
    }
    return next(event);
  });

  on("session.append", { door: "prompt" }, async ($, event, next) => {
    if (
      runtime.directory &&
      event.agentId === undefined &&
      event.origin.kind === "plugin" &&
      event.origin.name === "keylight-tell"
    ) {
      const { promptId } = await $.session.info();
      const prompt = event.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      await observe($, "tell-prompt", { session_id: await $.session.id(), prompt_id: promptId, prompt });
    }
    return next(event);
  });

  on("turn.start", async ($, event, next) => {
    if (runtime.directory && event.agentId === undefined) {
      if (runtime.session !== (await $.session.id())) return next(event);
      runtime.turn = event.turnId;
      runtime.prompt = (await $.session.info()).promptId;
      const ref = await observe($, "tell-start", {
        session_id: await $.session.id(),
        prompt_id: runtime.prompt,
        prompt: event.text,
        turn_id: event.turnId,
      });
      if (ref) {
        runtime.turns.add(event.turnId);
        const taken = `${runtime.directory}/taken-${ref}`;
        if (await $.fs.exists(taken)) await $.fs.remove(taken);
      }
    }
    return next(event);
  });

  on("turn.complete", async ($, event, next) => {
    if (runtime.directory && event.agentId === undefined) {
      if (runtime.session !== (await $.session.id())) return next(event);
      const ending = runtime.turn === undefined || runtime.turn === event.turnId;
      const prompt = runtime.turn === event.turnId ? runtime.prompt : undefined;
      // Every turn's end is reported, since a mid-turn tell is claimed after its turn starts. The turn
      // stays observed until its report is on disk, so the runner never sees it vanish unreported.
      await reportOutcome(
        $,
        runtime,
        "tell-end",
        {
          session_id: await $.session.id(),
          turn_id: event.turnId,
          ...(prompt && { prompt_id: prompt }),
          outcome: event.reason,
        },
        event.turnId,
      );
      runtime.turns.delete(event.turnId);
      if (ending) leaveTurn(runtime, event.turnId);
    }
    return next(event);
  });

  on("session.end", async ($, event, next) => {
    if (runtime.directory && event.reason === "unload") await observe($, "tell-gap", { session_id: runtime.session });
    return next(event);
  });
}
