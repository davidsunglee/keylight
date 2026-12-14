import type { Entity } from "../commands";
import { SOURCES, settingsForShow } from "./shared";

export const config: Entity = {
  commands: {
    show: {
      summary: "the merged workflow settings as YAML",
      options: SOURCES,
      details: [
        "Includes configured prompts, checks and harness arguments. Without --sources the output fits config.yaml.",
      ],
      run: async (invocation) => {
        const { printSettings } = await import("../inspect");
        return printSettings(await settingsForShow(invocation));
      },
    },
  },
};
