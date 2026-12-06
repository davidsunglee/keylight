import type { Command, Entity } from "../commands";
import { TaskError } from "../errors";
import { nextLine } from "../say";

const TASK = { task: { value: "TASK", about: "the task, when several are linked here; KEYLIGHT_TASK" } };

function holdCommand(action: "hold" | "release", summary: string, details: string[]): Command {
  return {
    summary,
    args: "<step>",
    options: TASK,
    details,
    run: async ({ config, task, positionals }) => {
      if (positionals.length !== 1)
        throw new TaskError(
          `keylight step ${action} takes one step name.\n${nextLine(`keylight step ${action} --help`)}`,
        );
      const [{ loadSettings }, { setStepHold }] = await Promise.all([import("../settings"), import("../supervised")]);
      return setStepHold(config, loadSettings(config.configDir), task, positionals[0]!, action === "hold");
    },
  };
}

export const step: Entity = {
  commands: {
    open: {
      summary: "open a pane to resume or start a step, and supervise the task from this one",
      options: {
        ...TASK,
        "take-over": { about: "supervise the task even while another live pane supervises it" },
        workflow: {
          value: "NAME",
          about: "continue the task on this workflow from the settings, keeping its done steps",
        },
      },
      details: [
        "Resumes the open supervised step or starts at the first unfinished step.",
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
        "During an outstanding tell, done and done-stop keep the step open for a fresh answer after the tell turn ends.",
        "Both completion answers require the step's evidence, even when its session never delivered.",
      ],
      run: async ({ config, task, positionals }) => {
        const [{ loadSettings }, { answerStep }] = await Promise.all([import("../settings"), import("../supervised")]);
        return answerStep(config, loadSettings(config.configDir), task, positionals[0] ?? "");
      },
    },
    hold: holdCommand("hold", "hold the named running autonomous step", [
      "The step can work and deliver while held. The hold survives runner and session restarts.",
    ]),
    release: holdCommand("release", "release the named held autonomous step", [
      "Release clears the hold. Delivery, turn end, outstanding tells and any fresh completion answer still govern completion.",
      "You can release the step while its runner is down.",
    ]),
    tell: {
      summary: "send an instruction to an open supervised step",
      args: "[--task TASK] (-- STEP TEXT | STEP --resend REF | STEP --dismiss REF)",
      options: {
        ...TASK,
        resend: { value: "REF", once: true, about: "authorize another submission of this attempt's tells" },
        dismiss: { value: "REF", once: true, about: "stop waiting for this attempt" },
      },
      details: [
        "For a new tell, pass STEP and TEXT as two shell-quoted literal arguments after --.",
        "A busy step receives waiting tells together on its next available turn. A tell sends a pending delivery back for revision.",
        "Use task status to see the words and progress, and task wait for the outcome. Use the reported decision reference to resend or dismiss.",
      ],
      run: async ({ config, task, positionals, value }) => {
        const resend = value("resend");
        const dismiss = value("dismiss");
        const deciding = resend !== undefined || dismiss !== undefined;
        if ((resend !== undefined && dismiss !== undefined) || positionals.length !== (deciding ? 1 : 2))
          throw new TaskError(
            `keylight step tell takes -- STEP TEXT with one quoted instruction, or STEP with --resend REF or --dismiss REF.
${nextLine("keylight step tell --help")}`,
          );
        const [{ loadSettings }, { tellStep }] = await Promise.all([import("../settings"), import("../tell")]);
        return tellStep(
          config,
          loadSettings(config.configDir),
          task,
          positionals[0]!,
          deciding ? { action: resend !== undefined ? "resend" : "dismiss", ref: resend ?? dismiss! } : positionals[1]!,
        );
      },
    },
    note: {
      summary: "leave a note for a later step's session",
      args: '"<text>"',
      options: {
        ...TASK,
        step: { value: "STEP", about: "the session step it is for; default the next one to open" },
      },
      details: [
        "The note waits in the task record and reaches the step's next session in its opening message, in a manual run too.",
        "Several notes for one step all arrive, in the order given. Write a note that starts with a dash after --.",
      ],
      run: async ({ config, task, positionals, value }) => {
        if (positionals.length !== 1) {
          throw new TaskError(
            `keylight step note takes the note as one quoted argument.\n${nextLine('keylight step note "TEXT"')}`,
          );
        }
        const [{ loadSettings }, { noteStep }] = await Promise.all([import("../settings"), import("../supervised")]);
        return noteStep(config, loadSettings(config.configDir), task, positionals[0]!, value("step"));
      },
    },
    reopen: {
      summary: "open a step's recorded session again in a further pane, outside the run",
      args: "<step>",
      options: {
        ...TASK,
        note: { value: "TEXT", about: "a message for the session to start from" },
      },
      details: [
        "The pane opens below the running step's, or to the right of this one when no step runs, and closes when its session is quit.",
        "Nothing about the task's progress changes. When the session is already open, says in which pane and opens nothing.",
      ],
      run: async ({ config, task, positionals, value }) => {
        const [{ loadSettings }, { reopenStep }] = await Promise.all([import("../settings"), import("../reopen")]);
        if (positionals.length !== 1) {
          throw new TaskError(
            `keylight step reopen takes the step to reopen.\n${nextLine("keylight step reopen --help")}`,
          );
        }
        return reopenStep(config, loadSettings(config.configDir), task, positionals[0]!, value("note"));
      },
    },
    event: {
      summary: "append to the step's event log (run by its session's hooks)",
      args: "<kind>",
      details: ["Reads the harness's hook payload on standard input."],
      run: async ({ positionals }) => {
        const { recordHook } = await import("../events");
        const result = recordHook(positionals[0] ?? "", await Bun.stdin.text(), process.env);
        if (typeof result === "string") throw new TaskError(result);
        if (result) console.log(result.output);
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
