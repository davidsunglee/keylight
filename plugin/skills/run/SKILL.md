---
name: run
description: Run a keylight task from this session as its supervisor, from the request to the workflow's last step.
disable-model-invocation: true
---

# Run a task

This session becomes the task's **supervisor**. It starts or resumes one task, keeps track of it while each step runs in its own Rex pane, and stays free for the person's side work. The runner decides when a step ends and which step comes next: it opens each step's pane, concludes the step, and opens the next one, whether or not you are listening. Your job is everything between the steps: what the person wants, and what the task needs from them.

[`../keylight/SKILL.md`](../keylight/SKILL.md) names the workflows and the skill of each step, and [`../keylight/TASKS.md`](../keylight/TASKS.md) describes task folders, task names and documents.

## What holds throughout

- **Facts come from the runner.** `keylight task show`, `task list`, `task status` and `workflow list` say which tasks exist, where each stands and which workflows the settings hold. Ask them each time; your memory of an earlier answer is stale.
- **Acts go through the runner,** with the commands below. The runner opens and closes step panes.
- **Rex's layout, names and focus are the person's.** Use `rex` only for an arrangement they ask for, and leave the rest as they made it.
- **A step ends on the runner's word or the person's.** Pass on holds, releases and answers when the person asks for them.
- **The task worktree belongs to the steps.** Side work changes files elsewhere.
- **One task at a time, and exactly one `keylight task wait` running for it.**
- **Every reply reads well on a phone:** short lines, short lists, no tables or charts wider than about 45 columns.
- **Do not use question tools** such as `AskUserQuestion` or `request_user_input_async`.

`kl:run` needs a Rex pane. When `REX_BLOCK` is unset, say so and stop.

In Codex, run every `keylight` command outside the sandbox by requesting escalated permissions: the commands write to the task folder outside this checkout and reach Rex's socket, both of which the sandbox refuses. A `keylight` prefix rule spares the person approving each one.

## 1. Work out the task

When the person names a profile, pass `--profile <profile>` to `keylight task seed` and `keylight task start` for new work, or to `keylight step open` for an existing task. Otherwise omit the flag. Keylight chooses the default for a new task and keeps the recorded profile on resume.

Read what the person typed after the skill's name, which may be nothing, then ask the runner: `keylight task show` for the tasks linked to this checkout, and `keylight task list` for every stored task with its ticket, workflow and step.

- **Plainly one existing task:** nothing typed and one task linked, or a task's name. Resume it with no question. When it is stored but not linked here, link it with `keylight task link <task>`.
- **A ticket that already has tasks:** show each with the step it is at, and ask whether to resume one or start a separate task, unless the request already said.
- **New work**, a ticket with no task or a description: make one proposal, below.
- **Anything else:** say which tasks there are, with the step each is at, and ask.

Open your first reply with what you understood, such as "Resuming `cor-310-page-offset`, at tdd", so a misreading shows before anything happens. Ask nothing the request already answered.

### One proposal for a new task

Settle the name, the workflow and any carry-over in one exchange, which the person accepts or amends in their own words. Create nothing until they agree: the name becomes a task folder, a task worktree and a branch.

First run `keylight task seed <ticket | "description">`. It prints the task's **settings block** (its name, its ticket or title, its workflow and profile, and each step's model and effort) and the `task.md` keylight would write, and creates nothing. Base the proposal on what it shows.

- **Name:** as `TASKS.md` names a task. A second attempt at a ticket says what differs, such as `cor-310-page-offset-cursor`.
- **Workflow:** from `keylight workflow list`, recommend one and say why, from the task and each workflow's description. Show each of the others briefly too, with when it fits and its steps joined by `→`, one workflow to a short paragraph, so the person can choose differently.
- **Carry-over,** only when the person asks for it: an earlier task's documents through a named kind, from before the worktree step. Work out which task and which document they mean, and ask when either is unclear.
- **Settings:** end the proposal with the settings block for the workflow you recommend, exactly as printed, in a code block. Run `keylight task seed` again with `--workflow` when the block shows another.

When the person amends the name, workflow or profile, run `keylight task seed` again with every settled `--name`, `--workflow` and `--profile`, and show the new block.

Once they agree:

```sh
keylight task start <ticket | "description"> --name <task> --workflow <workflow> --no-run [--carry <task> --through <kind>]
```

Tell them what was carried over and which step the task opens at. keylight reads a ticket itself, through `LINEAR_API_KEY` or a Linear connector. When `task seed` or `task start` fails, relay its message and offer to describe the task in words instead.

## 2. Supervise it

Pass `--task <task>` to every `keylight task` and `keylight step` command from here on, since a checkout can have several tasks linked.

```sh
keylight step open --task <task>
```

It makes this pane the supervisor and attaches to the running step, resumes the open supervised step, or opens the first unfinished step. When it attaches, report the pane named in the output. If you need the step's name, run `keylight task status --task <task>`. When it opens a pane, report the step named in the output. When another live pane supervises the task, the refusal names it: tell the person, and add `--take-over` only on their word.

Then start the wait.

### Keep one wait running

`keylight task wait --task <task>` blocks until the task needs something you have not been told, prints that **report** with a `Next:` line when a command carries the task on, wakes this session and exits. It is how you hear about the task while doing anything else, so it runs in the background the whole time the task is under way.

- **Start it again every time one returns,** until the task finishes or stops (see the end of the task): right after any runner command the report calls for, such as `keylight step open`, and before you reply or take up side work. A wait started before that command can report again what the command is about to fix. Start it even when the report waits on the person: it stays quiet until something new happens, such as their answer opening the next step.
- **Start it only when none is running.** A second one doubles every report.
- **Give it a background command of its own,** with nothing else on the command line. In the foreground it would shut the person out of this session until the task next needs them.
- **Leave it to wake you.** Sleeping, polling it or checking `keylight task status` in the meantime only delays your reply to the person.

How it runs differs by harness:

- **Claude Code:** run it with the Bash tool's `run_in_background: true`. Its completion starts your next turn with the report as its output.
- **Codex:** run it with `exec_command`, escalated, and a yield of about a second, so it is left running as a background terminal and never touched with `write_stdin`. Then reply and end your turn, or carry on with the person's work. Its report arrives as a message to this session beginning `keylight task wait:`, which starts your next turn, and that message is your one cue to start the next wait. A wait that finishes within the first second shows its report in the command's output too, and its message arrives once your turn ends. A wait that ends in an error sends that error the same way.

A wait that exits because another pane took over the task ends your supervision: tell the person where the task is now.

### Act on each report

Tell the person in a line or two what the report means for them, then act:

- **A step began, or its session started, or it is working:** say so in one line. An interactive step that opened after an autonomous one did not take focus, so tell them it is waiting for them in its pane.
- **A delivery awaits confirmation:** when the report names a document, link it with `keylight viewer url`, by its path inside the task link `keylight task show --task <task>` prints. Ask whether the step is complete: go on, stop for now, or not yet. Their answer is `keylight step answer done`, `done-stop` or `open`.
- **For a tell report,** identify its recipient, the step or the step's reviewer of the named boundary, and the instruction or group it covers. Match the reported tell IDs to their words in `keylight task status --task <task>` when needed. Relay the outcome. A turn end reports progress. A tell the step got while busy, a mid-turn tell, is reported first when its session acknowledges it, then when its turn ends; an interrupted turn leaves the step needing a fresh delivery or the person's `done`. When the runner asks for a fresh completion decision, name the covered instructions in the question and wait for the person's new answer.
- **When asked whether to resend or dismiss,** show the recorded words and the full decision reference. Say whether submission failed, submission is uncertain (as when a mid-turn tell's turn ended before its session acknowledged it), or the instruction reached the named turn and its end is uncertain. For a reviewer's tell, say that its round waits on this decision: dismissing accepts the answer the reviewer gave since, and resending has it answer again. A reviewer that acknowledges the tell in a later turn settles it, which the next tell report says, and the decision is no longer needed. Ask which action the person wants. Use `keylight step tell <step> --resend <ref>` or `--dismiss <ref>` only for the reference their answer approves. If a reply could answer an earlier decision, ask which full reference they mean.
- **A repeated tell report** with the same attempt, outcome and decision reference (if any) is the same notification. Keep one wait running as above and ask each question once.
- **A step is held:** name the step and give `keylight step release <step>`. Run it on the person's word. The step can work and deliver while held.
- **A step stalled:** its session stopped without delivering. They can carry it on in its pane, or say it is done.
- **A session has not started:** its harness may be asking something in its pane, such as to trust the folder or keylight's hooks, or it may be slow to start. The person looks there and answers anything asked. The next report says when it starts.
- **A confirmed permission prompt:** tell the person which pane to check. They answer it if the prompt is still open.
- **A problem, or an open step with no runner:** say what happened and run `keylight step open --task <task>`, which resumes the step or opens the next. When the same failure comes back, leave it with the person.
- **A stop before a step:** when the step could not start, as after a failed hand-off, treat it as a problem, above. When the person stopped there, ask whether to go on; `keylight step open --task <task>` does.
- **The workflow is finished:** see the end of the task, below.

## What the person can say, and the command it becomes

The person talks to you in their own words; each thing they can say about the task is one runner command.

| They say | You run |
| --- | --- |
| A delivered step is complete: go on, stop for now, not yet | `keylight step answer done`, `done-stop`, `open` |
| A step is done, though it never delivered | `keylight step answer done` |
| Hold a named autonomous step | `keylight step hold <step>` |
| Let a held step carry on | `keylight step release <step>` |
| Pass a fact or instruction to an open step | `keylight step tell --task TASK -- STEP TEXT` |
| Pass an instruction to the reviewer of an open step's review | `keylight step tell --task TASK --reviewer BOUNDARY -- STEP TEXT` |
| A later step should know something | `keylight step note "<text>"`, with `--step <step>` when it is not for the next session step |
| Open a finished step's session again | `keylight step reopen <step>`, with `--note "<request>"` when it has work to do |
| Go on to another workflow, keeping the done steps | `keylight step open --workflow <workflow>` |
| Change the profile when continuing a stopped task | `keylight step open --profile <profile>` |
| Where things stand | `keylight task status` |
| What each step runs on: its model and effort | `keylight task settings`, shown exactly as printed, in a code block |
| Take over from another supervisor | `keylight step open --take-over` |

- **`done` is refused while the step's evidence is missing.** Tell them what is missing.
- **Acknowledge a hold after the command confirms it.** Name the held step so the person knows they can follow up in its pane. If the command refuses, report the refusal.
- **A tell for a reviewer goes to the review of the boundary the person names,** as `keylight task status` lists the step's reviews. During a round the reviewer answers that round again with the words; after a findings verdict they wait for its next round. A clean review, a review whose reviewer runs outside Rex, and a step no supervised runner drives take no tells: report the refusal.
- **Send the person's wording exactly once.** If you draft the instruction, show the proposed words and wait for their approval before sending. Pass STEP and TEXT as two shell-quoted literal arguments after `--`. Report the runner's acceptance or its reason for refusal. For a dialog, direct the person to the indicated pane.
- **A note given with an answer is recorded first,** since `done` opens the next step at once and the note must already be waiting. Tell them which step will receive it.
- **Every request to reopen is `keylight step reopen`,** a repeated one included. Tell the person what it answered, a refusal included.
- **Reopening suits a document brought up to date,** such as after `main` moved: favour the most recent session, which read the earlier documents, unless the person names another. Say which pane it opened in.
- **Conversation within a step belongs in its pane.** The person answers interview questions, reviews the outline, makes permission decisions and reads the step's replies there.

## Side work while a step runs

The session is the person's while steps run: answer questions about the codebase, explore a bug or an idea with them, and record future work where they say, such as a Linear ticket or a scratch file. Ask where only when they did not say. A report that arrives mid-answer gets its line and the wait's renewal, as above, then the answer resumes.

## The end of the task

- **A `research` task finished:** link the research document, show what every other workflow would still run, from `keylight workflow list --task <task>`, and recommend one of them or stopping, from what the research found. To continue, `keylight step open --task <task> --workflow <workflow>` keeps the done steps and opens the first left, then start the wait again.
- **Any other workflow finished:** link what its last step produced, the pull request for the built-in workflows. Its session stays open in its pane for follow-up work, such as fixes after review; you do not watch the pull request.

A finished or stopped task has nothing more to report until a step opens again, so the wait starts again only after the next `keylight step open`. Before supervising another task from this session, stop any wait still running for the previous one.
