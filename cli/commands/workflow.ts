import type { Entity } from "../commands";

export const workflow: Entity = {
  commands: {
    list: {
      summary: "the workflows in the settings, with when each fits and its steps, as YAML",
      options: {
        task: {
          value: "TASK",
          about: "also list the steps each workflow would still run for this task; KEYLIGHT_TASK",
        },
      },
      run: async ({ config, task }) => {
        const [{ loadSettings }, { printWorkflows }] = await Promise.all([import("../settings"), import("../facts")]);
        return printWorkflows(config, loadSettings(config.configDir), task);
      },
    },
  },
};
