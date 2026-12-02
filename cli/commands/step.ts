import type { Entity } from "../commands";
import { TaskError } from "../errors";
import { nextLine } from "../say";

const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };

export const step: Entity = {
  commands: {
    open: {
      summary: "open a pane for the first step not done, and supervise the task from this one",
      options: {
        ...TASK,
        "take-over": { about: "supervise the task even while another live pane supervises it" },
        workflow: {
          value: "NAME",
          about: "continue the task on this workflow from the settings, keeping its done steps",
        },
      },
      details: [
        "Each step's runner opens the next step's pane below its own, and the last step's session stays open.",
        "While a runner is already driving the task, this pane supervises it and nothing else opens.",
        "When a finished run keeps its last session open, the pane opens below it, and that session closes once the new step starts.",
      ],
      run: async (invocation) => {
        const [{ loadSettings }, { openFirstStep }] = await Promise.all([
          import("../settings"),
          import("../supervised"),
        ]);
        const { config, task } = invocation;
        return openFirstStep(config, loadSettings(config.configDir), task, {
          takeOver: invocation.has("take-over"),
          workflow: invocation.value("workflow"),
        });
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
    answer: {
      summary: "give the person's answer to whether the open step is complete",
      args: "<done | done-stop | open>",
      options: TASK,
      details: [
        "done concludes the step and goes on, done-stop concludes it and stops, open sends its delivery back.",
        "done is refused while the step's evidence is missing, and concludes even a step that never delivered.",
      ],
      run: async ({ config, task, positionals }) => {
        const [{ loadSettings }, { answerStep }] = await Promise.all([import("../settings"), import("../supervised")]);
        return answerStep(config, loadSettings(config.configDir), task, positionals[0] ?? "");
      },
    },
    release: {
      summary: "hand a held autonomous step back, so it concludes once it delivers",
      options: TASK,
      details: [
        "Typing in an autonomous step's pane holds it: it is not concluded until the person hands it back, quits its session or answers done.",
        "A released step concludes once it has delivered and its turn has ended, at once when that has already happened; typing again holds it again.",
      ],
      run: async ({ config, task }) => {
        const [{ loadSettings }, { releaseStep }] = await Promise.all([import("../settings"), import("../supervised")]);
        return releaseStep(config, loadSettings(config.configDir), task);
      },
    },
    event: {
      summary: "append to the step's event log (run by its session's hooks)",
      args: "<prompt | turn-end | permission | tool-end>",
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
