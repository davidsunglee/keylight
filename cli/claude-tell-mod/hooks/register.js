function readiness(state) {
  if (state?.status === "waiting")
    return ["permission prompt", "sandbox request"].includes(state.waitingFor) ? "permission" : "question";
  if (state?.status === "busy") return "working";
  return state?.status === "idle" ? "idle" : "unknown";
}

async function read($, path) {
  return JSON.parse(await $.fs.read(path));
}

async function observe($, kind, payload) {
  const result = await $.process.run(["keylight", "step", "event", kind], { stdin: JSON.stringify(payload) });
  if (result.exitCode !== 0) throw new Error(result.stderr);
}

async function check($, { directory, launch, occurrence }, name) {
  const path = `${directory}/${name}`;
  const offer = await read($, path);
  const session = await $.session.id();
  if (offer.occurrence !== occurrence || offer.launch !== launch || offer.session !== session) return;
  const state = readiness((await $.session.info()).state);
  if (name.startsWith("ask-")) {
    const answer = `${directory}/answer-${name.slice(4)}`;
    await $.fs.write(answer, state);
    return;
  }
  if (state !== "idle") return;
  const taken = `${directory}/taken-${offer.ref}`;
  await $.fs.rename(path, taken);
  const result = await $.prompt.submit({ text: offer.message, asUser: true });
  if (result.drop !== undefined) {
    const drop = `${directory}/drop-${offer.ref}`;
    await $.fs.write(`${drop}.part`, result.drop);
    await $.fs.rename(`${drop}.part`, drop);
  }
}

async function tick($, runtime) {
  const { directory } = runtime;
  if (runtime.ticking || !directory) return;
  runtime.ticking = true;
  try {
    for (const entry of await $.fs.list(directory)) {
      if (/^(ask|offer)-[a-f0-9-]+$/.test(entry.name)) await check($, runtime, entry.name);
    }
  } finally {
    runtime.ticking = false;
  }
}

export function register(on) {
  const runtime = {};
  on("session.start", async ($, event, next) => {
    const directory = await $.env.get("KEYLIGHT_TELL_DIRECTORY");
    if (directory) {
      runtime.directory = directory;
      runtime.launch = await $.env.get("KEYLIGHT_STEP_LAUNCH");
      runtime.occurrence = await $.env.get("KEYLIGHT_STEP_OCCURRENCE");
      $.clock.every(250, () => tick($, runtime).catch(() => {}));
      await tick($, runtime);
    }
    return next(event);
  });

  on("turn.start", async ($, event, next) => {
    const { directory } = runtime;
    const ref = /^A note from the user for this step \[tell ([a-f0-9]+)\]:\n/.exec(event.text)?.[1];
    if (!directory || event.agentId !== undefined || !ref) return next(event);
    const path = `${directory}/taken-${ref}`;
    if (!(await $.fs.exists(path))) return next(event);
    const taken = await read($, path);
    const session = await $.session.id();
    if (taken.session === session && taken.message === event.text) {
      await $.fs.write(`${directory}/turn-${event.turnId}`, ref);
      await observe($, "tell-start", { session_id: session, prompt: event.text, turn_id: event.turnId });
      await $.fs.write(`${directory}/started-${ref}`, event.turnId);
    }
    return next(event);
  });

  on("turn.complete", async ($, event, next) => {
    const { directory } = runtime;
    const path = `${directory}/turn-${event.turnId}`;
    if (directory && event.agentId === undefined && (await $.fs.exists(path))) {
      await observe($, "tell-end", { session_id: await $.session.id(), turn_id: event.turnId, outcome: event.reason });
      const ref = await $.fs.read(path);
      await $.fs.remove(`${directory}/taken-${ref}`);
      await $.fs.remove(path);
    }
    return next(event);
  });
}
