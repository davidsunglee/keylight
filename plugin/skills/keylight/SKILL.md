---
name: keylight
description: The keylight workflow at a glance, and which skill to run at each step.
disable-model-invocation: true
---

Keylight takes a piece of work from question to pull request through a series of documents, each one written in its own session and read by the next. Every skill reads and writes the task folder described in [`TASKS.md`](TASKS.md).

Four workflows string the steps together, and `keylight task run` takes a task through one of them, each session step in a new session. `keylight workflow list` prints them with the ones the user defined:

- **design** (the default): research questions → research → technical design → structure outline → worktree → implementation → pull request
- **product**: the same, with product requirements before the technical design
- **direct**: grilling → worktree → implementation from the decisions → pull request
- **research**: research questions → research, ending at the research document

| Step | Skill | Produces |
| --- | --- | --- |
| Research questions | `kl:create-research-questions` | What the research must find out |
| Research | `kl:create-research` | How the codebase works today |
| Product requirements (optional) | `kl:create-prd` | What to build and why |
| Technical design | `kl:create-tdd` | How to build it, settled through an interview |
| Structure outline | `kl:create-structure-outline` | The work as thin, verifiable phases |
| Worktree | `kl:setup-worktree` | An isolated checkout linked to the task |
| Implementation | `kl:implement-outline` | The code, one phase at a time, each phase the outline marks reviewed |
| Implementation, direct | `kl:implement-decisions` | The code, straight from a decisions document, reviewed as a whole |
| Review, inside implementation or on its own | `kl:review-loop` | Review findings settled round by round until clean |
| Pull request | `kl:open-pr` | The PR description |

Each document has an `iterate-` skill (`kl:iterate-tdd`, `kl:iterate-research`, …) that revises it in place. `kl:show-me` explains anything visually along the way.

`kl:run`, invoked from a Rex pane, runs a task's whole workflow from that one session: it starts or resumes the task, and the runner opens each step in a pane beside it. It is the way to run a workflow.

Start by running `keylight task status` to see where the current task stands in its workflow, then tell the user which step comes next: `kl:run` carries the task on from there, `keylight task run` runs it in a terminal, or they can run the step's skill by hand.
