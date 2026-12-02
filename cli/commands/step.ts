// `keylight step`: what a step's session asks of the runner.

import type { Entity } from "../commands";
import { loadSettings } from "../settings";
import { currentRepo, TaskError } from "../task";

export const step: Entity = {
  commands: {
    gate: {
      summary: "print the prompt for a point inside a step",
      args: "[step] <gate>",
      details: ["The step is KEYLIGHT_STEP when only the gate is given."],
      run: async ({ config, positionals }) => {
        const { gatePrompt } = await import("../run");
        const settings = loadSettings(config.configDir);
        const [name = process.env.KEYLIGHT_STEP, point] =
          positionals.length > 1 ? positionals : [undefined, positionals[0]];
        if (!name || !point) {
          throw new TaskError("usage: keylight step gate <step> <gate>   e.g. keylight step gate tdd system-design");
        }
        console.log(gatePrompt(name, point, currentRepo().checkout, config, settings));
        return 0;
      },
    },
  },
};
