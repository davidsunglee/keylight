import type { Entity } from "../commands";
import { SOURCES, settingsForShow, settingsIn } from "./shared";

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
    show: {
      summary: "the ordered steps of a workflow and how each would launch, as YAML",
      args: "[NAME]",
      maxArgs: 1,
      options: {
        profile: { value: "NAME", about: "the profile to resolve the steps with", once: true },
        ...SOURCES,
      },
      details: ["Omitted names use the workflow and profile defaults. No task is needed."],
      run: async (invocation) => {
        const { printWorkflow } = await import("../inspect");
        return printWorkflow(await settingsForShow(invocation), invocation.positionals[0], invocation.value("profile"));
      },
    },
  },
};
