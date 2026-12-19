# keylight

A personal research, design, and implement (RDI) workflow for coding agents
(currently Claude Code and Codex), built around rich design artifacts on local disk.

## Layout

```text
keylight/
├── cli/        # the `keylight` command: workflow runner, task folders, viewer links
│   └── step-progress/  # an open step's transitions, observations and event log
├── core/       # document names and frontmatter shared by CLI and viewer
├── checks/     # repository checks and plugin tests
├── docs/adr/   # architectural decisions
├── viewer/     # local artifact viewer
└── plugin/     # the `kl` plugin, installed in Claude Code and Codex
    ├── .claude-plugin/  .codex-plugin/   # one manifest per tool
    ├── LICENSE, NOTICE  # the skills derive from HumanLayer's Apache-2.0 plugin
    └── skills/          # workflow skills, one directory per skill
        ├── keylight/   # shared: task-folder conventions, subagent briefs,
        │               # HTML artifact template; also the overview skill
        ├── show-me/    # visual conventions, used by other skills and on its own
        ├── create-*/   # one per document kind, each with its template and final answer
        ├── iterate-*/  # revise a document in place
        ├── review-loop/  # review and remediation rounds
        ├── run/        # kl:run: runs a task's workflow from one supervisor session
        └── setup-worktree/  implement-outline/  implement-decisions/  open-pr/
```

Everything shares one contract: the task folder below. Skills write into it,
the viewer reads it, and a future Pi extension would be another view of the
same files.

## Task folders

A task's documents live in its task folder under one central artifact root,
outside any repository, so they outlive task worktrees and can be backed up as
a unit.

```text
~/Artifacts/                              # KEYLIGHT_ROOT
└── <repo>/
    └── <task>/
        ├── task.md
        ├── 01-research-questions-<slug>.md
        ├── 02-research-<slug>.md
        ├── 03-tdd-<slug>.md
        ├── 04-structure-outline-<slug>.md
        ├── pr-description.md
        └── *.html                        # diagrams, mockups

<checkout>/.artifacts/tasks/<task>  ->  ~/Artifacts/<repo>/<task>
```

The task link is ignored through `.git/info/exclude`, never `.gitignore`.
`<repo>` is the repository's name, shared by all its checkouts.

```sh
keylight task show               # the task linked here, and its files
keylight task link <task>        # create it (or reuse it) and link it here
keylight task list               # tasks stored for this repository, with ticket, workflow and step
keylight task next tdd <slug>    # path for the next numbered document
keylight task scratch            # the task's scratch page (see Workflows)
```

A shared checkout can have several tasks linked; name one with `--task <task>`
or `KEYLIGHT_TASK`. Every command names what it acts on, `keylight <entity>
<command>`: `keylight --help` lists them, and `keylight task --help` or
`keylight task run --help` goes one level deeper. Quote paths with spaces.
Commands that take a fixed number of arguments reject extra words before acting.
`task seed` and `task start` still accept a description across several words.

## Workflows

**Run a workflow with `kl:run`**: `/kl:run` in Claude Code, `kl:run` in Codex,
from a session in a Rex pane. Say what to work on after it, a ticket, a task's
name or a description, or nothing to resume the task linked to the checkout.
That session becomes the task's supervisor: it proposes a name and workflow
for new work, starts the run, whose runner opens each step in a pane beside
it, asks you to confirm interactive steps, and passes on what you say for
the open step or a later one, while staying free for side work. It does all of this with the
commands in [A supervised run in Rex panes](#a-supervised-run-in-rex-panes).

`keylight task run` takes a task through a workflow, a new session for each
session step. It is a plain loop: start the step's session, wait for it to end, check
what the step was meant to leave behind, start the next. No model decides the
order.

| Workflow | Steps |
| --- | --- |
| `design` (default) | research-questions → research → tdd → structure-outline → worktree → implement-outline → pr |
| `product` | the same, with `prd` before `tdd` |
| `direct` | grill → worktree → implement-decisions → pr |
| `research` | research-questions → research, and no branch or pull request |

```sh
keylight task start COR-310                     # seed from a Linear ticket, then run; the ticket is read through
                                                # LINEAR_API_KEY or, without it, a Claude Code or Codex Linear connector
keylight task seed COR-310                      # print the settings block and task.md it would start, creating nothing;
                                                # takes --name, --workflow and --profile as task start does
keylight task start "what to build" --workflow direct
keylight task start COR-310 --name cor-310-cursor --carry cor-310 --through research
                                                # a separate task that starts with cor-310's research
keylight task run                               # go on from the first open step
keylight task run --from tdd                    # go back to a step: resumes its session (--fresh starts it over)
keylight task run --from tdd --until tdd        # one step; --dry-run prints the commands instead
keylight task run --note "start with the CLI"   # a note for the first session the run starts
keylight step note "keep phases small"          # a note for the next session step, or --step STEP
keylight step tell --task retry-policy -- implement-outline 'Cover the empty migration.'
keylight task status                            # the steps, how far they are and what the task needs, as YAML
keylight task settings                          # the settings block: each step's model and effort, and its roles'
keylight workflow list [--task TASK]            # each workflow, when it fits and its steps (and what a task has left)
keylight workflow show design --profile codex   # the steps in order and how each would launch
keylight profile list                           # the default profile and each profile's harness
keylight profile show claude                    # harness defaults and step overrides
keylight config show                            # the merged workflow settings
```

`--carry` copies the earlier task's newest document of each kind, in workflow
order, through the kind `--through` names, and the steps those documents
finish count as done. Only documents from before the worktree step can be
carried, and the earlier task is left as it was.

`task start --dry-run` creates nothing. It names the task it would create
and prints each step's session from where that task would begin, with the
steps carried documents finish already done.

- **Headless steps** run unattended and the next step starts when they end:
  research questions, research and pull request. Messages and tool
  calls are shown as they happen.
- **Interactive steps** are ordinary sessions. When you quit one, the runner
  asks whether the step is complete:

  ```text
  Is the technical design complete?
  (1) Yes, proceed to the structure outline
  (2) Yes, stop for now
  (3) Yes, send a note to the next session
  (4) No
  Choose 1-4 [1]:
  ```

  Enter picks the first answer. "No" keeps the step open, and the next
  `keylight task run` resumes the same session, in Claude Code and in Codex.
  `confirm: false` on the step skips the question, and `title` sets how the
  question names it. Both implementation steps are interactive with
  `confirm: false` so you can answer questions during implementation and
  the runner can continue without a separate confirmation.
- **A note for the next session.** The third answer asks for a line of text
  for the next session step: a new session gets it in its opening message, and
  a resumed one as its first message. `keylight task run --note "…"` does the
  same for the first session step of the run, so `--from tdd --note "…"` takes
  the note straight back into the TDD's session. A note that starts with a dash
  is written `--note="-…"`. `keylight step note "…"` keeps one at any time for
  the next session step to open, or for a later one named with `--step`.
  Notes for one step accumulate and all arrive, in the order given; each
  reaches one session, and `keylight task status` lists them until then.
- **A step is finished when its evidence is there**: its document exists, or
  every phase heading in the decisions document carries ✅, or its `check`
  command passes. An implementation step also needs its
  [reviews](#reviews-inside-implementation). Otherwise the runner stops and
  says what is missing.
- **The worktree step is a code step**: keylight creates the task worktree
  itself, without a session. `keylight task worktree` runs it by hand.

Run it in a Rex tab per task: `rex run -- keylight task run`.

### Reviews inside implementation

Each implementation step reviews its own work with `review-loop`: a
reviewer reviews the committed change against a review prompt, a subagent
in the implementing session remediates, and the rounds repeat until the
review is clean. A **review** is numbered by its prompt in the task folder's
`reviews/` and covers one **boundary**, such as `implementation` or
`phase-3`; its rounds, findings and remediation notes sit beside the prompt
in `reviews/NN-<boundary>/`.

- **What the step needs.** `implement-decisions` reviews the whole
  implementation from the task worktree's base commit, as boundary
  `implementation`. `implement-outline` reviews each phase whose `#### Review`
  in the outline starts with Yes, as `phase-N`, and every phase must say Yes
  or No there. Either step can start further reviews, such as `phase-3-fix`
  after a fix the person found at a manual check, and every review it starts
  counts. The step is finished only with each of those reviews clean, its
  findings published as accepted, every phase marked ✅ and the task worktree
  clean. A review run outside the workflow, or a findings file left in the
  folder, counts for nothing. A step running either skill under another name
  needs the same reviews.
- **Who reviews.** A profile's `reviewer` names the reviewer's harness,
  model and effort, and a step can name its own; see
  [Workflows, steps and profiles](#workflows-steps-and-profiles). The person
  can choose another for one review when asking for it. The first round pins
  the reviewer and base commit for the whole review.
- **Where it runs.** Inside Rex the reviewer is an ordinary Claude Code or
  Codex session in a pane below the implementing session's, kept across the
  review's rounds and closed once the review is clean. On a phone, swipe to
  it. Outside Rex it runs headless, one process per round, resuming the same
  conversation. Either way it can read the checkout and Git, and write
  nothing there. A Claude Code reviewer is told to read with one plain
  command at a time, since Claude Code refuses any call with a part it cannot
  see is read-only.
- **A checkout new to Claude Code.** A Claude Code reviewer in Rex first asks
  in its pane to trust a checkout Claude Code has not seen, such as a new
  clone; worktrees of a trusted repository are covered. While Rex shows that
  dialog and the reviewer has yet to start, the round command, `keylight task
  wait` and `keylight task status` say the reviewer's pane is asking to trust
  the checkout. Answer it there, and the round goes on.
- **Telling the reviewer something.** In a supervised run, ask the
  supervisor to tell the reviewer of a boundary:
  `keylight step tell --task TASK --reviewer phase-3 -- STEP TEXT`. During a
  round the reviewer answers the round again with your words; after a
  findings verdict they wait for the next round. A tell outstanding for a
  reviewer keeps the step open, as one for its session does.
- **Where a review stands.** `keylight task status` lists each review the
  step started, with its number, round and state. A round whose reviewer's
  pane asks to trust the checkout is `awaiting trust`, with the checkout and
  the pane.
- **A lost reviewer.** When the reviewer's conversation is gone, the
  implementing session briefs a replacement from the prompt, the accepted
  rounds, the ledger and your decisions, and the same round goes on.
  Anything less, such as a closed pane or a runner replaced mid-round,
  resumes the same conversation.
- **Without Keylight.** `review-loop` also runs on its own, from any Git
  checkout, with only the installed plugin: Codex reviews unless you choose
  another reviewer, and its files go to the folder you name, or to a folder
  outside the checkout.

The built-in `direct` workflow used to end in a separate `review` step.
Settings of your own that name `review` in a workflow must remove it or
define the step themselves, and `keylight step reopen review` on an older
task needs that definition. An outline task whose phases were reviewed before
reviews were recorded in the task needs each of those phases reviewed again
as `phase-N` before its implementation step finishes; `implement-outline`
does this when it resumes.

### A supervised run in Rex panes

These are the commands `kl:run` drives; you can also run them yourself from a
shell pane. `keylight step open`, from a Rex pane, makes that pane the task's
**supervisor** and opens a pane to its right for the open supervised step or
the first unfinished step. It runs the workflow from there with
`keylight task run --supervised`. Every session step, headless ones included,
is an ordinary session in its pane, which you can watch and type into.

- **A session delivers its step** by running `keylight step deliver` as its
  last act; the runner asks for that in the opening message. The command is
  refused while the step's evidence is missing, with what is missing, so the
  session can put it right. It is also refused while a tell has yet to reach
  the session, awaits its acknowledgement or awaits your decision. Accepting a
  tell withdraws any earlier delivery, so the session delivers again once it
  has addressed the tell.
- **An autonomous step** (`mode: headless`) is done once it has delivered,
  its turn has ended, and any hold has been released. Its runner opens the next step's pane below its own and
  exits, and its pane closes. If the session quits before delivering, the
  runner leaves the step open and reports the failure to the supervisor.
- **Ask the supervisor to tell an open step something.** Give it the exact
  instruction, or approve wording it drafts. `keylight step tell --task TASK -- STEP TEXT`
  takes the step and exact words as two shell-quoted arguments and reports
  whether the runner accepted the tell. A step that is idle receives waiting
  tells together, in order, as its next turn. A busy step receives them as a
  **mid-turn tell**: after the next tool call its session makes, or as its
  turn finishes, the session gets them as context headed
  `Keylight tell attempt REF`, marked as your own words, and runs
  `keylight step ack REF` before anything else. Tells too long to pass whole
  that way wait for the next idle turn. The supervisor reports the
  acknowledgement, then how the turn ends; an acknowledged turn that you
  interrupt is reported as interrupted. A mid-turn tell that its turn ends
  without acknowledging asks you to resend or dismiss it. A permission or question
  dialog stays yours to answer in the step pane, where you also read replies.
  An accepted revision sends a pending delivery back to the same conversation,
  resuming it if you already quit.
- **A tell keeps the step open through its turn.** Your own hold is independent.
  If you say `done` or `done-stop` while a tell is outstanding, the supervisor
  asks for a fresh decision once the runner is ready.
- **Ask the supervisor to hold the named autonomous step** before following up
  in its pane. The supervisor runs `keylight step hold STEP` and confirms when
  the hold is recorded. Prompts affect turn tracking. The step can work and
  deliver while held, and its hold survives runner restarts, session exits and
  supervisor changes. `keylight step release STEP` hands it back to automatic
  completion. With evidence present, `keylight step answer done` or
  `done-stop` can finish a held step directly.
- **An interactive step is confirmed from the supervisor.** Once its session
  delivers it, or you quit the session, it waits for your answer, given with
  `keylight step answer`: `done` concludes it and opens the next step,
  `done-stop` concludes it and stops, and `open` sends it back to its session,
  resuming the session if you had quit it. `done` is refused while the step's
  evidence is missing, and concludes a step that never delivered. A step with
  `confirm: false` concludes on its delivery.
- **Focus moves only when you opened the step**: an interactive step's pane
  takes it when `keylight step open` or your answer opened it, never after an
  autonomous step.
- **`keylight task wait`** is the supervisor's background command. It waits
  until the task needs something the supervisor has not been told (a step
  began, a delivery awaits an answer, a step is held or stalled, a session has
  not started, starts after that, or waits at a permission prompt, the run
  stopped, the workflow finished, or a tell attempt was acknowledged or has an
  outcome),
  prints it and wakes the supervisor's session: Claude Code by exiting, Codex
  by queueing the line to its own session with `codex queue`. The task record
  keeps what was last reported so a new supervisor hears where the task stands.
  If a wait exits after waking the supervisor but before recording that wake,
  the next wait can repeat the report. `keylight task status` prints the
  current condition as `needs` and shows each tell's words, time and progress.
  When a tell needs your decision, the supervisor shows you the words,
  the observed outcome and the full decision reference, and asks
  whether to resend or dismiss. Use `keylight step tell STEP --resend REF` or
  `keylight step tell STEP --dismiss REF` with the full reference the report
  gives for that decision.
- **A permission alert means the harness confirmed a human prompt.** Claude
  Code sends a `permission_prompt` notification when it is waiting for you.
  The supervisor hears about each confirmation, including a prompt you
  answered before the wait reported it. Check the indicated pane if it is
  still open.
  Codex shows permission requests, automatic review, and any denial reason in
  the step's pane. If a step recovers after a denial, it carries on. If it stops
  without delivering or exits with an error, the supervisor reports the stall
  or failure.
- **A task has one supervisor.** `keylight step open` from another pane is
  refused while the supervisor's pane is alive, unless given `--take-over`,
  and the old supervisor's wait then exits. While a runner is already driving
  the task, `keylight step open` only makes its pane the supervisor. Autonomous
  steps go on whether or not a supervisor is there.
- **The last step's session stays open** for follow-up work until you quit it.
- **A finished step's session opens again** with `keylight step reopen STEP`,
  resumed in a further pane below the running step's, or to the right of the
  supervisor when no step runs, with `--note "…"` as its first message. It is
  outside the run: the task's progress does not change, nothing is delivered,
  and the pane closes when you quit the session. When that session is already
  open, the command names its pane instead, and refuses a `--note`, which is
  said in that pane.
- **A finished task continues on another workflow** with
  `keylight step open --workflow NAME`, its done steps kept: a `research`
  task goes on to `design`, say, at `tdd`. The first step left opens below the
  retained session's pane, which closes once that step starts, or to the right
  of the supervisor when the session has been quit. The `grill` step reads a
  research document the task folder already has.
- **The runner records each step's pane and progress in the task record**, and
  each session's hooks report to an event log in the task folder, so a runner
  that dies is replaced by running `keylight step open` again: it resumes the
  step's session, concludes the step if its session had finished or you
  answered `done`, or keeps a delivery waiting for release or your answer. A split or
  startup failure is kept for `keylight task status` to show.
- **Rex marks the task's tab and session** while a step needs you: each
  step's runner reports its state as Rex program status (OSC 7501), as
  working, as blocked on a question or a permission, as done once the last
  step concludes, or as an error.
- **A step's session may ask something in its pane before it starts.** Codex
  can ask to trust the checkout, and asks to trust keylight's hooks ("Hooks need review") in a Codex step's pane
  until they are trusted. Claude Code may ask to trust a checkout it has not
  seen. A session no hook has reported from 15 seconds
  after its launch counts as not started, which is how a session at such a
  dialog, or one slow to start, shows. The wait reports the step again once
  its session starts.

### Workflows, steps and profiles

[The built-in settings](cli/config.yaml) define the workflows, steps and
profiles. New tasks use the `design` workflow and `claude` profile by default.
A **profile** sets the harness, model and effort for each session. Choose one
with `--profile` when starting or continuing a task.

| Step | `claude` | `codex` |
| --- | --- | --- |
| Grilling, product requirements and technical design | Claude Code · Fable | gpt-6.3-astra |
| Structure outline | Codex · gpt-6.2-sol | gpt-6.2-sol |
| Other session steps | Claude Code · Opus | gpt-6.2-sol |
| Reviewer of implementation | Codex · gpt-6.1-sol | Claude Code · Opus |

Both profiles use high effort for every session. The `claude` profile also
sets Sonnet at high effort for subagents in research questions and research.
The `codex` profile runs every session in Codex. Its research subagents
inherit the session's model and effort unless you override them in Codex or
request a different assignment.

#### Inspect the settings

Run `keylight workflow show` to see the default workflow under the default
profile. Try `keylight workflow show --profile codex` to compare the same
steps under Codex. Each session step shows the launch settings Keylight
would supply, and an implementation step its reviewer. A code step such as
`worktree` has no launch. For an existing
task's progress and saved choices, use `keylight task status`.

`keylight profile show` prints the default profile's definition, including
overrides for steps outside the default workflow. Give a profile name to
inspect another. `keylight config show` prints all merged settings in
`config.yaml` format, including prompts, shell checks and harness arguments.
Review the output before sharing it.

All three commands print YAML and ignore the current task. They never run
shell checks or start sessions. Outside Git they use the built-in and personal
settings. Add `--sources` to see the files Keylight read and where each
setting came from. For example, `keylight workflow show research --sources`
can show that a step's model comes from the project and its effort from
your personal settings. An explicit workflow or profile name is marked
`command line`.

`keylight task settings` prints a task's **settings block**: its name, its
ticket or title, its workflow and profile, then each step's model and effort,
with those of the subagents, implementer, reviewer and remediator it hands
work to. It fits a phone's width. `keylight task seed` prints the same block
for the task it would start, so `kl:run` shows it in its proposal. A setting
the profile leaves out reads as the harness's default, and a step that cannot
launch says so, with the reason under the block.

#### Where settings come from

Keylight reads up to three files in this order. Later files win when they
set the same field.

1. [Built-in settings](cli/config.yaml)
2. Personal settings in `$XDG_CONFIG_HOME/keylight/config.yaml`, or
   `~/.config/keylight/config.yaml` when `XDG_CONFIG_HOME` is unset.
   `--config DIR` or `KEYLIGHT_CONFIG` selects a different personal directory.
3. Project settings in `.keylight/config.yaml` at the Git checkout root,
   even when you run Keylight from a subdirectory. A supervised step in a
   task worktree delivers against the runner’s checkout settings.

**Use Keylight in repositories you trust.** Keylight loads project settings
automatically. A project can run shell checks, choose skills and change
harness arguments and permissions. Review the file before running a task
on an unfamiliar branch.

For example, a project can choose Codex for new tasks, change the effort
for a single step and move the Claude profile's structure outline to Claude
Code. It can also add a profile and a workflow.

```yaml
defaults:
  workflow: design
  profile: codex

profiles:
  codex:
    steps:
      research: { effort: medium }
  claude:
    steps:
      structure-outline: { harness: claude }
  frugal:
    harness: claude
    harness-defaults:
      claude: { model: sonnet, effort: medium }

workflows:
  quick:
    description: A small fix whose shape is already clear.
    steps: [grill, worktree, implement-decisions, pr]
```

- A workflow replaces the entire named workflow, including its description
  and ordered steps. A step can name any installed skill.
- Defaults, step definitions and profile entries merge field by field.
  `args` and `subagents` each replace the whole field. `subagents` sets
  the model and effort for subagents in Claude Code.
- A new profile names its `harness`. A step can select a different one.
  Keylight applies the selected harness's `harness-defaults`, then the
  profile's entry for the step. A personal step setting therefore wins
  over a project harness default. Set the same step field to override it.
- When a step changes harness, it drops inherited settings for that step
  and uses the new harness defaults plus any fields in the new step entry.
  For example, switching `claude`'s `tdd` to Codex selects Sol and drops Fable.
- `reviewer: { harness, model, effort }` on a profile or a step chooses who
  reviews an implementation step. Each field comes from the step's reviewer,
  then the profile's, then the profile's `harness-defaults` for the
  reviewer's harness. A reviewer that changes harness keeps none of the
  model and effort it would inherit, and changing the implementing harness
  leaves the reviewer as it was. In Rex a profile of your own must name a
  reviewer harness for its implementation steps.

#### Choosing a profile for one task

```sh
keylight task start "Investigate the cache" --name cache --profile codex --no-run
keylight task run --task cache --profile claude --dry-run
keylight step open --task cache --profile claude
```

`task start`, `task run` and `step open` accept `--workflow` and `--profile`.
A task remembers the names you choose. Changing a default affects new tasks.
A dry run of an existing task previews a change without saving it. The runner
reads settings again before each step, so edits to a named profile apply to
later steps. Stop a live supervised run before switching profiles.

When upgrading from `workflows.yaml`, move personal settings to `config.yaml`
using the layout above. The built-in profile formerly called `default` is
now `claude`. Resume an older task with `--profile claude` to update its record.

#### Harness permissions

Without a Keylight `permissions` setting, every Codex step uses
`--approve-for-me` with the task folder added as writable. The flag selects
workspace-write and on-request approvals through automatic review. The `pr`
step uses this same policy to request approval for a push or a GitHub command
when needed. Use a Codex version that supports the flag (verified on 0.174.0).
For a rejected flag, update Codex or choose an explicit sandbox in the Keylight
profile. The session keeps its selected policy after startup errors and denials.

`permissions` sets Claude Code's permission mode (`auto` for an autonomous
step) or an explicit Codex sandbox. An explicit Codex sandbox, including
`workspace-write`, takes precedence and keeps the existing approval behavior,
including `never` for supervised autonomous steps. Put Codex sandbox selections
in `permissions`. Keylight rejects conflicting sandbox, approval policy, and
approval reviewer overrides in `args`. Native Codex profiles remain available,
and Keylight's default flag takes precedence over inherited approval settings.

#### Questions in prose

Sessions put their questions to you in prose. Every session keylight launches
runs without a structured-question tool: its Claude Code settings deny
`AskUserQuestion`, and every Codex command it builds, reviewers and the Linear
read included, passes `-c tools.experimental_request_user_input.enabled=false`.
No setting turns this off. Keylight rejects Codex `args` that set
`tools.experimental_request_user_input` or the whole `tools` table; remove such
a line from the profile.

The supervisor is your own session, so no launch flag reaches it. The `run`
skill tells it not to use question tools. To enforce that, add these to your
own harness config:

```text
Claude Code settings.json    "permissions": { "deny": ["AskUserQuestion"] }
Codex config.toml            [tools.experimental_request_user_input]
                             enabled = false
```

### Prompts you always add

Text you would otherwise paste goes in a file, and the runner or the skill
delivers it. The repository's copy wins over your personal one:

```text
<repo>/.keylight/prompts/<name>.md      then      ~/.config/keylight/prompts/<name>.md
```

| File | Delivered |
| --- | --- |
| `<step>.md`, e.g. `tdd.md` | appended to the step's opening message |
| `<step>.<gate>.md`, e.g. `tdd.system-design.md` | when the session reaches that gate |

A **gate** is a point inside a step where the skill runs
`keylight step gate <step> <gate>` and carries out what it prints, as a message
from you delivered at that moment. The default text ships with each skill as
`gate-<gate>.md`:

| Step | Gate | When |
| --- | --- | --- |
| `tdd` | `system-design` | the system design is settled, or `iterate-tdd` changed it |
| `tdd` | `risks` | the program design is settled, or `iterate-tdd` changed it |
| `tdd` | `naming` | the `risks` gate is complete |
| `tdd` | `file-layout` | you’ve reviewed the names and the design reflects your choices |
| `tdd` | `program-design` | the `file-layout` gate is complete |
| `structure-outline` | `review` | the outline has been written, or `iterate-structure-outline` changed it |

When writing or revising a TDD, you review the names before file layout, even
if the agent proposes no renames. You approve each design section. Risks and
file layout pause only for decisions.

A `create-` skill and its `iterate-` skill share one gate text. The TDD's
lenses and gates are defined once, in
`plugin/skills/create-tdd/lenses-and-gates.md`.

The shipped `file-layout` text treats 1,500 lines as a reason to look at a
file. A repository with its own limit states it in
`.keylight/prompts/tdd.file-layout.md`.

### Diagrams in a terminal session

A terminal draws text only: Mermaid shows as source and HTML artifacts do not
show. Documents are unaffected, since the viewer renders them. For a diagram
that belongs in a conversation message, the session adds it to the task's
**scratch page** and puts the link in the message:

```sh
keylight task scratch < entry.md   # add an entry at the top of scratch.md, print its link
keylight task scratch              # just the link, to open before a session
```

Keep the page open beside the session; it reloads as entries arrive, newest
first. Text shapes (call trees, file trees, diffs, pseudocode) stay in the
message. The rule lives in `plugin/skills/keylight/SCRATCH.md` and is referenced by
`show-me`, `create-tdd`, `iterate-tdd`, `create-prd`, `iterate-prd` and the
`grill` step. Later steps skip `scratch.md` when they read the task folder.
With no task linked, the page goes to `<root>/<repo>/scratch/`.

### Coding standards

`create-tdd` and `implement-decisions` read `CODING_STANDARDS.md` at the
repository root. In a TDD session its design principles are the **lenses**
every recommendation is judged through. Each review measures the change
against the same file, so design and review share one source.

## Skills

| Step | Skill |
| --- | --- |
| Research questions | `create-research-questions` |
| Research | `create-research` |
| Product requirements (optional) | `create-prd` |
| Technical design | `create-tdd` |
| Structure outline | `create-structure-outline` |
| Worktree | `setup-worktree` |
| Implementation | `implement-outline` (runs `review-loop` on the phases the outline marks for review) |
| Implementation, direct | `implement-decisions` (from a decisions document, then runs `review-loop` on the whole) |
| Review, inside implementation or on its own | `review-loop` (a reviewer reviews, a subagent fixes, until clean) |
| Pull request | `open-pr` |
| The whole workflow, from one session | `run` |

The skills are one plugin, so every name carries its prefix: `/kl:create-tdd`
in Claude Code, `kl:create-tdd` in Codex. Each document has an `iterate-`
skill. `kl:keylight` shows this table and where the current task stands. In
Claude Code the workflow skills run only when invoked by name.

Two skills come from outside this repository and are used by name:
`grilling`, the first step of the `direct` workflow, and `code-review`, the
two-axis review that `review-loop` hands to its reviewer. A Claude Code
reviewer finds `code-review` in Claude Code's own `skills` folder.

**One definition, referenced.** Anything two skills need lives once and is
reached by a relative link: `../keylight/TASKS.md` (task folders, document
naming, formatting rules), `../keylight/SUBAGENTS.md` and `../keylight/agents/`
(subagent briefs), `../keylight/HTML-ARTIFACTS.md` (HTML pages and their
template), `../show-me/SKILL.md` (visual conventions). An `iterate-` skill
reuses its `create-` skill's final answer. The links resolve because the
plugin keeps the skills as sibling directories.

**Subagents are briefs, not named agents.** A skill dispatches a
general-purpose subagent and tells it to read a brief by path. Nothing is
registered with Claude Code or Codex, and the same brief works in both.

### Install

```sh
git clone https://github.com/davidsunglee/keylight.git
cd keylight
bun install

# The command: a wrapper in any directory on PATH.
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec bun "%s/cli/keylight.ts" "$@"\n' "$PWD" > ~/.local/bin/keylight
chmod +x ~/.local/bin/keylight

# Claude Code: one link, named for the skill prefix. The plugin loads from the
# repository, so edits apply to the next session.
mkdir -p ~/.claude/skills
ln -s "$PWD/plugin" ~/.claude/skills/kl

# Codex: register the repository as a marketplace, then install from it.
codex plugin marketplace add "$PWD"
codex plugin add kl@keylight
```

Update with `git pull` in the checkout, then `bun install` if `bun.lock`
changed. The wrapper and the Claude Code link run from the checkout, so the
next command and session use the update. A running viewer keeps the old code,
so restart it with `keylight viewer stop` (the next `keylight viewer open`
starts it again), then reload any open viewer tab. Codex installs a copy of `plugin/`.
After a pull or a skill change, refresh the copy:

```sh
codex plugin remove kl@keylight && codex plugin add kl@keylight
```

Refresh it with every update of the command as well: in a workflow,
`review-loop` hands its rounds to `keylight`, and a copy older or newer than
the command says so and leaves the review open until both match.

A runner can keep working through an update. If an updated command times out
waiting for a pre-update task lock, let the older command finish and retry.
A process that died before the update can leave an empty `.keylight.lock` in
the task folder. Stop every pre-update Keylight process for that task before
removing an abandoned lock. If an updated process dies holding the lock, the
next updated command that writes to the task recovers it automatically.

`claude plugin disable kl@skills-dir` and `codex plugin remove kl@keylight`
turn the plugin off without touching the repository.

The agent must be able to write to the artifact root, which is outside the
worktree:

- **Sessions started by `keylight task run`** are given the task's folder
  automatically, and the runner starts the viewer first.
- **Claude Code, by hand:** add the root to `permissions.additionalDirectories`.
- **Codex, by hand:** add it to `sandbox_workspace_write.writable_roots`.
  Codex's sandbox also blocks local network, so `keylight viewer url` prints
  the link without being able to start the viewer; keep one running
  (`keylight viewer open`).

## Viewer

Renders the artifacts in a browser: GitHub-flavored Markdown, Mermaid
diagrams, highlighted code, line-colored diffs, frontmatter, task lists, and
HTML artifacts embedded inline from `task-artifact` fences. When a document changes
on disk, the viewer keeps your place relative to the last heading you reached.
If that heading disappears or you haven't reached one, it keeps the previous
scroll position. The layout works on a phone.

Every top-level section folds from its heading (the top level is the highest
heading level below the title), and its entry in the sidebar's outline folds
separately. The sidebar hides with the button at the top left or Cmd-B, and
resizes by dragging its edge (double-click the edge to reset). Folds, the
sidebar's state and its width are remembered per device.

The task index lists every task newest first, with a filter. By project
arranges the same tasks under a header per project, newest project first; a
header folds its group, and its arrow opens the project's page. The chosen
arrangement is remembered per device. A project's page, `/view/<project>`,
reached from the project's crumb above any of its documents, lists that
project's tasks newest first with the filter. Back restores the filter you
used on that page. Opening the same link afresh starts with an empty filter.

```sh
keylight viewer open                         # task index
keylight viewer open path/to/03-tdd-x.md
keylight viewer url  path/to/03-tdd-x.md     # print the link only (what skills call)
keylight viewer stop
```

A path may go through a task link; it resolves to the same viewer link.

| Setting | Flag | Environment | Default |
| --- | --- | --- | --- |
| Artifact root | `--root` | `KEYLIGHT_ROOT` | `~/Artifacts` |
| Port | `--port` | `KEYLIGHT_PORT` | `4747` |
| Base URL for printed links | `--public-url` | `KEYLIGHT_PUBLIC_URL` | `http://localhost:<port>` |
| Personal directory (settings, prompts and themes) | `--config` | `KEYLIGHT_CONFIG` | `~/.config/keylight` |

### Themes

A theme is a [Ghostty theme file](https://ghostty.org/docs/features/theme):
`background`, `foreground`, and the 16 `palette` colors. The viewer uses nine
values from it (background, text, secondary text, six hues) and derives every
other color, including diagram colors, in the stylesheet. Hues are adjusted
only as far as needed to stay readable on the background.

```text
~/.config/keylight/
├── themes/<name>     # one theme per file; symlinks are fine
├── theme.conf        # light = <name> / dark = <name>
└── custom.css        # optional: override any CSS variable by hand
```

- **Auto** (the default) uses the `theme.conf` pair, chosen by the device's
  light or dark appearance. Open pages restyle when these files change.
- **The picker** in the top bar overrides Auto for that browser only, so a
  phone and a laptop can differ. The choice is kept in the browser.
- With no config directory the viewer uses its built-in light and dark
  palette and hides the picker.

`viewer/integrations/theme.zsh` connects this to the Theme utility in
`~/.config/theme`: it links every slug's Ghostty theme into `themes/` and
writes `theme.conf` from Theme's state. Add the function to `apply.zsh` and
call `_theme_write_keylight` from `_theme_propagate`.

### On a phone

The viewer listens on loopback only. To reach it from another device, put it
behind Tailscale and tell keylight the address so printed links use it:

```sh
tailscale serve --bg 4747
export KEYLIGHT_PUBLIC_URL=https://<machine>.<tailnet>.ts.net
```

### Safety

- Only files under the artifact root are served.
- Requests for an unknown host name are refused.
- HTML artifacts run sandboxed, both when embedded and when opened directly,
  so their scripts cannot reach the viewer or read other artifacts.
- Raw HTML in Markdown is limited to a list of formatting tags. Anything else
  is shown as text, so `Stream<T>` in prose stays visible.

## Checking a change

GitHub runs five jobs on every pull request and every push to `main`, each one
`bun run` script. `main` takes a change only through a pull request whose five
jobs pass, merged by rebase so its commit subjects land as checked; the owner
can bypass. Before pushing, run the ones a change touches:

| Script | Checks | Needs |
| --- | --- | --- |
| `bun run check` | Types, Biome format and lint (complexity included), tests with per-file coverage, duplication, dead code, file sizes | The checkout, offline |
| `bun run check:browser` | The viewer's render check at desktop and phone width | WebKit (below) |
| `bun run check:audit` | No locked dependency has a known advisory | The network |
| `bun run check:commits [base]` | Each commit subject in `<base>..HEAD` is `type(scope): subject`; the base defaults to `origin/main` | The branch's history |
| `bun run check:harness` | Flags built for Claude Code and Codex appear in their `--help`: the CLI's for workflow sessions, and the review loop's for its headless and native reviewers | `claude` and `codex` installed |

`check:harness` also runs weekly, since a CLI release can drop a flag without a
change here.

No job shows what a model does inside a step. Verify a skill or runner change
by running it in a real session in a scratch repository.

### The viewer in a browser

These tools drive headless WebKit, the engine behind Safari on Mac and iPhone
(`bunx playwright install webkit` once). The fixtures in `viewer/test/fixtures/`
hold one document per thing the viewer renders; a new rendering feature adds one.

```sh
# Start a viewer over the committed fixtures and render-check them at desktop and phone width,
# then check live updates and the Tasks filter at each width.
bun run check:browser

# Render every document that has a diagram (every document with --all) in a running viewer;
# report failed or missing diagrams, a document route that answers other than 200 (a redirect included),
# artifacts not found or not loading, script errors and sideways overflow. Documents are .md and .mdx files.
bun viewer/test/render-check.ts --root <dir> [--port N] [--mobile] [--all] [--match TEXT] [--limit N] [--shots DIR]

# Check that an open document shows a change its stream never reported. Starts its own viewer.
bun viewer/test/live-check.ts [--mobile]

# Check the filter on the task index in both arrangements and on a project page, and that By project's groups
# fold, show all, pin their headers and follow the filter, and that the arrangement survives a reload without a
# flash. Starts its own viewer.
bun viewer/test/filter-check.ts [--mobile]

# Screenshot one page.
bun viewer/test/shot.ts /view/<path> out.png [--mobile] [--dark] [--at CSS] [--theme NAME]
```
