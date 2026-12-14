import type { Config } from "../config";

export async function settingsIn(config: Config) {
  const [{ loadSettings }, { checkoutRoot }] = await Promise.all([import("../settings"), import("../task")]);
  return loadSettings(config.configDir, process.env.KEYLIGHT_STEP_CHECKOUT ?? checkoutRoot());
}

export const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };
