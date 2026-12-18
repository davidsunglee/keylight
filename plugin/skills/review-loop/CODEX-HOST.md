# Invoking the loop from Codex

Host branch for [`SKILL.md`](SKILL.md). Use these mechanics for the round command and remediator dispatch; the main skill owns the loop's semantics and gates.

## Run the round

Run step 2's round command from the worktree using `exec_command` with a short initial yield. Request escalated permissions for it at launch: inside the workspace sandbox the command can neither start a reviewer nor reach Rex. When it returns a live `session_id`, continue that same session with `write_stdin` until it exits. Poll in intervals no longer than 60 seconds and keep the user updated between polls. The live session owns the round; starting a second command for it only joins the same round.

The unified shell session handles the long runtime, so the command itself stays in the foreground rather than being suffixed with `&`.

The round has returned only when the shell tool reports a terminal exit. The last line of its output is the accepted findings path; its exit status is step 2's. Then apply step 2's completion criterion in the main skill.

## Dispatch the remediator

Spawn one general-purpose write-capable sub-agent with [`REMEDIATOR.md`](REMEDIATOR.md) as its brief, as [`../keylight/SUBAGENTS.md`](../keylight/SUBAGENTS.md) describes. After the brief's path, its task contains only:

- the absolute worktree path
- the absolute `findings.json` path
- the absolute `ledger.jsonl` path
- the round number

Pass paths and no rewritten finding prose. Wait for it to finish before judging the round. It is the only subagent writing to the worktree during remediation.

Subagents inherit the parent turn's live permissions. Run the loop from a parent turn whose writable roots include the worktree and the review directory.
