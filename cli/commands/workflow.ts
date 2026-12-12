import type { Entity } from "../commands";
import { settingsIn } from "./shared";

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
        const { printWorkflows } = await import("../facts");
        return printWorkflows(config, await settingsIn(config), task);
      },
    },
  },
};
