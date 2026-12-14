import type { Entity } from "../commands";
import { SOURCES, settingsForShow, settingsIn } from "./shared";

export const profile: Entity = {
  commands: {
    list: {
      summary: "the default profile and each profile's harness, as YAML",
      run: async ({ config }) => {
        const { printProfiles } = await import("../facts");
        return printProfiles(await settingsIn(config));
      },
    },
    show: {
      summary: "the merged profile definition, as YAML",
      args: "[NAME]",
      maxArgs: 1,
      options: SOURCES,
      details: ["Without NAME, shows the default profile. Use workflow show to see the launch for each step."],
      run: async (invocation) => {
        const { printProfile } = await import("../inspect");
        return printProfile(await settingsForShow(invocation), invocation.positionals[0]);
      },
    },
  },
};
