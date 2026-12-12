import type { Config } from "../config";

export const settingsIn = async (config: Config) => (await import("../settings")).loadSettings(config.configDir);

export const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };
