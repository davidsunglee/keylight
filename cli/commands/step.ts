import type { Command, Entity } from "../commands";
import { TaskError } from "../errors";
import { nextLine } from "../say";
import { settingsIn, TASK } from "./shared";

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
      const { setStepHold } = await import("../supervisor");
      return setStepHold(config, await settingsIn(config), task, positionals[0]!, action === "hold");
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
        profile: { value: "NAME", about: "continue the task with this profile, keeping its done steps" },
      },
      details: [
        "Resumes the open supervised step or starts at the first unfinished step.",
        "Each step's runner opens the next step's pane below its own, and the last step's session stays open.",
        "While a runner is already driving the task, this pane supervises it and nothing else opens.",
        "When a finished run keeps its last session open, the pane opens below it, and that session closes once the new step starts.",
      ],
      run: async (invocation) => {
        const { openFirstStep } = await import("../panes");
        const { config, task } = invocation;
        return openFirstStep(config, await settingsIn(config), task, {
          takeOver: invocation.has("take-over"),
          workflow: invocation.value("workflow"),
          profile: invocation.value("profile"),
        });
      },
    },
    deliver: {
      summary: "say the step's work is finished (run by its session)",
      details: [
        "Refused while the step's evidence is missing, with what is missing.",
        "Refused while the person's tells have yet to reach the session, await its acknowledgement, or await the person's decision.",
        "A tell accepted afterwards withdraws the delivery, so the session delivers again once it has addressed the tell.",
      ],
      run: async ({ config }) => {
        const { deliverStep } = await import("../supervisor");
        return deliverStep(await settingsIn(config), process.env);
      },
    },
    review: {
      summary: "run a round of a review the step's work must pass (run by its session's review-loop skill)",
      options: {
        boundary: { value: "NAME", once: true, about: "what the review covers, such as phase-3 or implementation" },
        prompt: { value: "PATH", once: true, about: "the numbered review prompt, which numbers the review" },
        round: { value: "N", once: true, about: "the round to run: the current one again, or the next" },
        harness: { value: "claude|codex", once: true, about: "the reviewer's harness; default the profile's reviewer" },
        model: { value: "MODEL", once: true, about: "the reviewer's model" },
        effort: { value: "EFFORT", once: true, about: "the reviewer's effort" },
        "replacement-context": {
          value: "BRIEF",
          once: true,
          about: "what a new reviewer goes on, once the last one's conversation is gone",
        },
      },
      details: [
        "Prints where the round's accepted findings are. A conversation that is gone exits 3 until the round is retried with --replacement-context.",
        "Round 1 reserves the review before its reviewer starts, and pins the reviewer and base commit; from then the step needs a clean result from it.",
        "A newer review prompt for the same boundary starts a review that replaces the last one once that one is clean.",
      ],
      run: async ({ config, value }) => {
        const { reviewStep } = await import("../review");
        const names = ["boundary", "prompt", "round", "harness", "model", "effort", "replacement-context"];
        const args = Object.fromEntries(names.map((name) => [name, value(name)]));
        return reviewStep(await settingsIn(config), process.env, args);
      },
    },
    ack: {
      summary: "acknowledge a mid-turn tell (run by its session, first)",
      args: "<ref>",
      details: [
        "A mid-turn tell arrives as context naming this command with its attempt's reference.",
        "Refused once the turn it was passed into has ended or the person has decided on it; the supervisor then asks the person.",
      ],
      run: async ({ positionals }) => {
        if (positionals.length !== 1)
          throw new TaskError(
            `keylight step ack takes the tell attempt's reference.\n${nextLine("keylight step ack --help")}`,
          );
        const { acknowledgeTell } = await import("../supervisor");
        return acknowledgeTell(process.env, positionals[0]!);
      },
    },
    answer: {
      summary: "give the person's answer to whether the open step is complete",
      args: "<done | done-stop | open>",
      maxArgs: 1,
      options: TASK,
      details: [
        "done concludes the step and goes on, done-stop concludes it and stops, open sends its delivery back.",
        "During an outstanding tell, done and done-stop keep the step open for a fresh answer after the tell turn ends.",
        "Both completion answers require the step's evidence, even when its session never delivered.",
      ],
      run: async ({ config, task, positionals }) => {
        const { answerStep } = await import("../supervisor");
        return answerStep(config, await settingsIn(config), task, positionals[0] ?? "");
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
      summary: "send an instruction to an open supervised step, or to its reviewer",
      args: "[--task TASK] [--reviewer BOUNDARY] (-- STEP TEXT | STEP --resend REF | STEP --dismiss REF)",
      options: {
        ...TASK,
        reviewer: { value: "BOUNDARY", once: true, about: "send it to the reviewer of the step's review of BOUNDARY" },
        resend: { value: "REF", once: true, about: "authorize another submission of this attempt's tells" },
        dismiss: { value: "REF", once: true, about: "stop waiting for this attempt" },
      },
      details: [
        "For a new tell, pass STEP and TEXT as two shell-quoted literal arguments after --.",
        "A busy step receives waiting tells together on its next available turn. A tell sends a pending delivery back for revision.",
        "With --reviewer, a tell during a review round makes the reviewer answer that round again with the words; after a findings verdict it waits for the next round's prompt. A clean verdict takes no more tells.",
        "Use task status to see the words and progress, and task wait for the outcome. Use the reported decision reference to resend or dismiss.",
      ],
      run: async ({ config, task, positionals, value }) => {
        const resend = value("resend");
        const dismiss = value("dismiss");
        const reviewer = value("reviewer");
        const deciding = resend !== undefined || dismiss !== undefined;
        if (
          (resend !== undefined && dismiss !== undefined) ||
          (deciding && reviewer !== undefined) ||
          positionals.length !== (deciding ? 1 : 2)
        )
          throw new TaskError(
            `keylight step tell takes -- STEP TEXT with one quoted instruction, optionally with --reviewer BOUNDARY, or STEP with --resend REF or --dismiss REF.
${nextLine("keylight step tell --help")}`,
          );
        const { tellStep } = await import("../tell");
        return tellStep(
          config,
          await settingsIn(config),
          task,
          positionals[0]!,
          deciding ? { action: resend !== undefined ? "resend" : "dismiss", ref: resend ?? dismiss! } : positionals[1]!,
          reviewer,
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
        const { noteStep } = await import("../supervisor");
        return noteStep(config, await settingsIn(config), task, positionals[0]!, value("step"));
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
        const { reopenStep } = await import("../reopen");
        if (positionals.length !== 1) {
          throw new TaskError(
            `keylight step reopen takes the step to reopen.\n${nextLine("keylight step reopen --help")}`,
          );
        }
        return reopenStep(config, await settingsIn(config), task, positionals[0]!, value("note"));
      },
    },
    event: {
      summary: "append to the step's event log (run by its session's hooks)",
      args: "<kind>",
      maxArgs: 1,
      details: [
        "Reads the harness's hook payload on standard input.",
        "Kind review takes a workflow reviewer's observation, which goes to its review's own log.",
      ],
      run: async ({ positionals }) => {
        const { recordHook, recordReviewObservation } = await import("../hooks");
        const [kind = ""] = positionals;
        const stdin = await Bun.stdin.text();
        const result = kind === "review" ? recordReviewObservation(stdin) : recordHook(kind, stdin, process.env);
        if (typeof result === "string") throw new TaskError(result);
        if (result) console.log(result.output);
        return 0;
      },
    },
    gate: {
      summary: "print the prompt for a point inside a step",
      args: "[step] <gate>",
      maxArgs: 2,
      details: ["The step is KEYLIGHT_STEP when only the gate is given."],
      run: async ({ config, positionals }) => {
        const [{ gatePrompt }, { currentRepo }] = await Promise.all([import("../run"), import("../task")]);
        const settings = await settingsIn(config);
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
