# Replacing a lost reviewer

Reference for [`SKILL.md`](SKILL.md) step 2, when the round command exits 3: the reviewer's harness confirmed that the review's conversation is gone. Reach for it only then. Any other failure — a pane Rex cannot reach, a process still running, an interrupted wait — leaves the conversation in place, and retrying the same command resumes it.

A replacement reviewer starts with none of the lost one's memory. You give it what it needs in a **brief**, and the round command passes the brief through unchanged with the round's usual prompt.

## Write the brief

Build it from the review's files, citing paths rather than retyping findings:

- **Review prompt** — its path, and that the replacement measures the same change from the same `base`.
- **Accepted rounds** — each earlier round's `findings.json` and `remediation.md` by path, with the round number and verdict.
- **Ledger** — its path, and the ids raised more than once with the rounds each was raised in.
- **Human decisions** — each gate the user answered: the finding or question, and their choice in their own words. A gate still waiting for the user stays open: stop at it rather than replacing the reviewer.
- **Where the round stands** — which round is being redone and that the replacement answers that round, reusing ids for findings that still stand.

Done when every earlier round and every answered gate appears in the brief, and no finding is restated in your own words.

## Retry the round

Retry the same round with the same prompt and boundary, adding the brief:

```bash
bun "$SKILL/scripts/review.ts" --boundary "$BOUNDARY" --prompt "$PROMPT" \
  --round "$ROUND" --replacement-context "$BRIEF"
```

The command keeps the review's number, base, reviewer and round count. It takes a brief only while that round's conversation is lost: when it answers that the conversation is not lost, a replacement is already under way, so retry without `--replacement-context` to join it. Return to step 2 of [`SKILL.md`](SKILL.md) with its exit status.
