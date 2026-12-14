# Sub-agents

A **brief** in [`agents/`](agents/) defines each sub-agent role: what it is for, how it works, and what it returns.

| Brief | Role |
| --- | --- |
| `codebase-locator` | Finds where code lives. Returns file locations grouped by purpose. |
| `codebase-analyzer` | Explains how specific code works, with `file:line` references. |
| `codebase-pattern-finder` | Finds existing implementations to model new work on, with code. |
| `web-search-researcher` | Answers a question from the web, with sources. |
| `outline-implementer` | Implements one phase of a structure outline. |

## Dispatch

Spawn a general-purpose sub-agent. Its prompt is the brief's absolute path with the instruction to read and follow it, then the task, then any paths it needs:

```text
Read /absolute/path/to/keylight/agents/codebase-locator.md and follow it.

Task: find where retry policy is configured and where it is consumed.
```

The sub-agent reads the brief itself, so the brief's text stays out of your prompt.

For the four read-only research briefs, use the person's model and effort choices when given. Otherwise, leave both unset in Codex so the sub-agent inherits the session settings. In Claude Code, let the profile choose.

Run sub-agents in the foreground, in parallel when their questions are independent. Wait for each result before you continue.

On a host without sub-agents, read the brief and do its work in this session.

## Investigating feedback

Use the [dispatch procedure](#dispatch) above. Choose `codebase-locator` to find
files, `codebase-analyzer` to trace behavior and dependencies, and
`codebase-pattern-finder` to locate examples, conventions and tests.
Ask for file and line references so you can check the evidence yourself.
