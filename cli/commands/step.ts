import type { Entity } from "../commands";
import { TaskError } from "../errors";
import { nextLine } from "../say";

const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };

export const step: Entity = {
  commands: {
    open: {
      summary: "open a pane for the first step not done, to the right of this one",
      options: TASK,
      details: ["Each step's runner opens the next step's pane below its own, and the last step's session stays open."],
      run: async ({ config, task }) => {
        const [{ loadSettings }, { openFirstStep }] = await Promise.all([
          import("../settings"),
          import("../supervised"),
        ]);
        return openFirstStep(config, loadSettings(config.configDir), task);
      },
    },
    deliver: {
      summary: "say the step's work is finished (run by its session)",
      details: ["Refused while the step's evidence is missing, with what is missing."],
      run: async ({ config }) => {
        const [{ loadSettings }, { deliverStep }] = await Promise.all([import("../settings"), import("../supervised")]);
        return deliverStep(loadSettings(config.configDir), process.env);
      },
    },
    event: {
      summary: "append to the step's event log (run by its session's hooks)",
      args: "<prompt | turn-end>",
      details: ["Reads the harness's hook payload on standard input."],
      run: async ({ positionals }) => {
        const { recordHook } = await import("../events");
        const problem = recordHook(positionals[0] ?? "", await Bun.stdin.text(), process.env);
        if (problem) throw new TaskError(problem);
        return 0;
      },
    },
    gate: {
      summary: "print the prompt for a point inside a step",
      args: "[step] <gate>",
      details: ["The step is KEYLIGHT_STEP when only the gate is given."],
      run: async ({ config, positionals }) => {
        const [{ gatePrompt }, { loadSettings }, { currentRepo }] = await Promise.all([
          import("../run"),
          import("../settings"),
          import("../task"),
        ]);
        const settings = loadSettings(config.configDir);
        const [name = process.env.KEYLIGHT_STEP, point] =
          positionals.length > 1 ? positionals : [undefined, positionals[0]];
        if (!name || !point) {
          throw new TaskError(
            `keylight step gate needs a gate, and a step when KEYLIGHT_STEP is not set.\n${nextLine("keylight step gate --help")}`,
          );
        }
        console.log(gatePrompt(name, point, currentRepo().checkout, config, settings));
        return 0;
      },
    },
  },
};
