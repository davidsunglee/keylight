import type { Invocation } from "../commands";
import type { Config } from "../config";

async function readIn(config: Config) {
  const [{ readSettings }, { checkoutRoot }] = await Promise.all([import("../settings"), import("../task")]);
  return readSettings(config.configDir, process.env.KEYLIGHT_STEP_CHECKOUT ?? checkoutRoot());
}

export async function settingsIn(config: Config) {
  return (await readIn(config)).settings;
}

export async function settingsForShow(invocation: Invocation) {
  const { settings, sources } = await readIn(invocation.config);
  return { settings, sources: invocation.has("sources") ? sources() : undefined };
}

export const SOURCES = { sources: { about: "also show which file supplied each setting" } };

export const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };
