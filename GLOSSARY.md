# keylight

Keylight takes a piece of work from question to pull request through a workflow of steps, each writing documents that the next step reads, and shows those documents in a local viewer.

## Places

**Artifact root**:
The one central folder, outside every repository, that holds every task folder and is the only place the viewer serves from.
_Avoid_: store, artifacts dir

**Task folder**:
A task's real folder in the artifact root, `<root>/<repo>/<task>`, holding its documents, artifacts and task record.
_Avoid_: store, artifact store, task dir

**Project**:
A folder directly under the artifact root that is not itself a task, holding one repository's task folders and named for it, or `scratch` for scratch pages made outside any repository.
_Avoid_: group, repo (for the folder)

**Task link**:
The symlink `<checkout>/.artifacts/tasks/<task>` through which a checkout reaches a task folder.
_Avoid_: dir

**Checkout**:
Any git working tree a person or session works in, the repository's main one included.
_Avoid_: worktree (for the general case), workspace

**Task worktree**:
The checkout the worktree step creates for one task, where its implementation steps run.
_Avoid_: worktree (unqualified), workspace

**Base commit**:
The commit a task worktree starts from, against which its implementation is reviewed.
_Avoid_: fixed point, starting commit

## Definitions

**Settings**:
The defaults, workflows, steps and profiles Keylight loads in order from its built-in file, the user's file and the project's file. `keylight config show` prints the merged settings.
_Avoid_: config (except in `config.yaml` and CLI names), workflows (for the whole)

**Workflow**:
A named, ordered list of steps, with a description of when it fits. A task follows one at a time and can continue on another, its done steps kept.

**Step**:
One entry in a workflow: either a session step or a code step.
_Avoid_: stage

**Session step**:
A step carried out by a session that opens with a skill.

**Code step**:
A step carried out by keylight itself, such as creating the task worktree.
_Avoid_: run step

**Headless step**:
A session step with `mode: headless`, which a manual run runs unattended to the end.

**Autonomous step**:
A headless step as a supervised run runs it: an ordinary session that advances without the person's confirmation once it delivers.

**Interactive step**:
A session step a person works in, which ends on their answer unless it sets `confirm: false`: a manual run asks for it when they quit the session, and a supervised run once its session delivers the step or they quit it.

**Evidence**:
What a step must leave behind to count as finished: its document, all its phases marked done, or its check passing. An implementation step's evidence also includes a clean task worktree and a clean review of each boundary it plans and of each boundary its session started reviewing, checked against the findings each review accepted, so a tell that revises a review's round makes earlier evidence stale.
_Avoid_: unmet, requirements

**Profile**:
A named choice of harness, with launch defaults for each harness and overrides for individual steps. A task keeps its profile name across runs.

**Launch**:
A profile resolved for one step: the harness, model, effort, permissions and arguments its session starts with.

**Resolved workflow**:
A workflow's steps under one profile, each with its launch or the reason it cannot launch.

**Settings block**:
The plain-text summary keylight prints of what a task runs on: its name, its ticket or title, its workflow and profile, then each step's model and effort with those of its subagents, implementer, reviewer and remediator.

## Progress

**Task**:
One piece of work, named in kebab case, with one task folder shared by every checkout working on it.

**Task description**:
The request a task starts from, kept as `task.md` in its task folder.
_Avoid_: summary, the ask, seed text

**Seed**:
To create a task's description from a ticket or from a person's words.

**Carry-over**:
Copying an earlier task's documents, up to a named document kind from before the worktree step, into a new task, whose steps they finish count as done.
_Avoid_: import, fork

**Task record**:
What keylight keeps about a task's progress that its documents cannot show: its workflow, profile, checkouts, base commit, step progress, the person's answers, notes, tells and their submission attempts, the pane whose runner drives it, the pane of its retained session, the panes of reopened sessions, and its supervisor's pane with what that supervisor was last told.
_Avoid_: state

**Run**:
One invocation that takes a task through a range of its workflow's steps.

**Manual run**:
A run a person starts by typing `keylight task run` at a terminal, which starts each session in the foreground and asks its questions there.

**Supervised run**:
A run started by `keylight step open` in a Rex pane, in which every session step is an ordinary session in its own pane and each step's runner opens the next step's pane.

**Supervisor**:
The session a person runs a task from, usually through `kl:run`, in the Rex pane that ran `keylight step open` for it; a task has one at a time, and `keylight task wait` tells it what the task needs.

**Answer**:
The person's word, given through the supervisor with `keylight step answer`, on whether a step is complete: done, done and stop, or not yet.

**Hand-off**:
A supervised run's runner opening the next step's pane as it exits.

**Retained session**:
The last step's session, which a supervised run keeps open in its pane once the step is done, for follow-up work, until the person quits it or the task continues on another workflow.

**Hold**:
The person's recorded request to delay automatic completion of a named autonomous step. It stays in effect across runner, session and supervisor changes. Release hands the step back to automatic completion. An affirmative answer can conclude it once its evidence is present.
_Avoid_: pause, steer lock

**Stall**:
The state of an autonomous step whose session is idle after a turn ended without delivering and with no background work.

**Open step**:
A step that has begun and is not finished; its session can be resumed or its evidence is missing.
_Avoid_: started, unfinished

**Step occurrence**:
One time a step opens. It keeps the same identity when the runner or session is replaced. Rerunning a completed step or starting it afresh creates another occurrence.
_Avoid_: opening

**Done step**:
A step whose evidence was there and, for an interactive step, that the person confirmed complete.

## Sessions

**Harness**:
Claude Code or Codex, the program a session step's session runs in.
_Avoid_: tool, agent CLI

**Linear connector**:
A harness's own connection to Linear, through which keylight reads a ticket in a one-shot session when `LINEAR_API_KEY` is not set or fails.
_Avoid_: Linear MCP, Linear plugin

**Session**:
One harness conversation carrying out one step. A native reviewer's conversation is the reviewer's own, not a session of the step.

**Resume**:
To start a session's harness again on the same conversation.
_Avoid_: continue

**Opening message**:
The first message a new session receives: the skill to run, the step's prompt, any prompt files, any notes.

**Note**:
A line a person leaves for the next session of a later step, delivered in a new session's opening message or as a resumed session's first message. A step's notes accumulate and arrive together, in the order given.

**Tell**:
An instruction the person sends through the supervisor to an open step, for its session or, with `--reviewer`, for the native reviewer of one of its numbered reviews. The task record keeps its exact words, acceptance time, step occurrence and review number. A reviewer's tell during a round revises the round's request, so only findings written after it finish the round; while its receipt is uncertain, the round asks the reviewer to answer again at most once and keeps that answer until the person resends or dismisses the tell; after a findings verdict it waits for the next round's prompt; a clean verdict refuses it. Any outstanding tell keeps the step from completing.

**Submission attempt**:
One attempt by the runner to give a tell or group of tells to their recipient, the step's session or a native reviewer. Its task-wide reference links the submitted words to the recipient's observed turn; each recipient's attempts settle in acceptance order, independently of the other's.

**Mid-turn tell**:
A submission attempt that reaches a busy session during its current turn, as context from the session's own hook after a top-level tool call or at its Stop, instead of as a new prompt once it is idle.

**Acknowledgement**:
A recipient's proof that a mid-turn tell reached it: a step's session runs `keylight step ack REF` in the turn the tell was passed into, and a native reviewer writes the file `acknowledgement-REF` in its launch's private directory. The reviewer's write also counts in a later turn of the same launch, once the passed turn ended without it and before the person decides on the attempt; only findings the reviewer writes after that acknowledgement can finish the round. Its states are _ack requested_ and _ack received_.

**Reopen**:
To resume a step's recorded session in a further pane, outside the run, with `keylight step reopen`; the task's progress does not change.
_Avoid_: revisit (which is a run going back into a step with `--from`)

**Delivery**:
A session's statement, made with `keylight step deliver`, that its step's work is finished; refused while the step's evidence is missing.

**Event log**:
A step's append-only record, in its task folder, of what its supervised session's hooks, its delivery and its runner observed. Each workflow review keeps its own beside it, of what its native reviewer's hooks observed, which settles the reviewer's submission attempts.

**Gate**:
A named point inside a step where the skill fetches a message to act on.

**Prompt file**:
A file of text a person always wants delivered, either with a step's opening message or at one of its gates.

**Brief**:
The instructions a subagent is told to read by path.
_Avoid_: agent definition

## Documents

**Document**:
A Markdown file in a task folder.

**Document kind**:
What a document is, such as `research`, `tdd` or `decisions`, named in its file name `NN-<kind>-<slug>.md`.

**Slug**:
The short kebab-case part of a document's file name that tells documents of one kind apart.
_Avoid_: description

**Review prompt**:
A document saying what one review of the implementation is aimed at; a task's review prompts are kept in its `reviews/` folder, beside the rounds of each review.

**Review**:
The reviewing of one change against one review prompt, numbered by the prompt's file name prefix. Its first round pins its base commit and reviewer; it keeps one reviewer conversation across its rounds, replaced only when the harness confirms it gone, from a brief the invoking session writes. A workflow review, started by the live session of an implementation step, is kept in the task record as the step's evidence; a standalone review is kept beside its prompt and counts for no step.

**Boundary**:
The point in the work a review covers, such as `phase-2` or `implementation`, named in lowercase kebab case. A newer review of the same boundary supersedes a finished one. An implementation step plans the boundaries its skill calls for: `implementation` for `kl:implement-decisions`, and `phase-N` for each outline phase whose Review says Yes for `kl:implement-outline`.

**Round**:
One numbered pass of a review: the reviewer's findings, accepted once and published as the round's `findings.json`, then the remediation they lead to. The invoking session asks for each round by number; asking again for a round returns its accepted findings, joins its reviewer or recovers it, and never starts a second reviewer.

**Native reviewer**:
A review's reviewer as an interactive session in a Rex pane below the session that asked for the review, kept open across the review's rounds and closed once it is clean. A review begun in Rex keeps one. Until its first hook reports, a pane Rex shows at its harness's folder-trust dialog is _awaiting trust_ of the checkout, which the person answers in that pane. Its hooks attribute each observation to the reviewer's own top-level turn; they do not guard against forgery by a process running as the same user.

**Headless reviewer**:
A review's reviewer run as one process per round, for a review begun outside Rex.

**Phase**:
A numbered section of a structure outline or decisions document, marked ✅ when done. An outline phase's Review section starts with Yes or No, deciding whether it gets a review.

**Artifact**:
Any file the viewer serves from the artifact root.

**HTML artifact**:
A self-contained page in a task folder, shown sandboxed, on its own or embedded in a document.

**Scratch page**:
A task's page of visuals shown during conversations, newest first; never an input to a step.

**Viewer**:
The local web server that shows the documents and artifacts under the artifact root, and nothing outside it; started in the background on first use.
_Avoid_: server, preview
