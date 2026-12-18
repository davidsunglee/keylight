---
name: review-loop
description: Runs the two-axis review in a Codex or Claude Code reviewer, remediates the findings it returns, and re-reviews the residuals round after round until clean. Use when the user wants changes reviewed, review findings verified and remediated, or a review looped until no findings remain.
---

A reviewer reviews, a dedicated subagent remediates, and the loop repeats until **clean**. One **round** is review → remediate → judge. Rounds continue on their own; the loop stops only at a **gate**.

**Clean** is the terminal state: no `blocking` and no `should-fix` finding on either axis. Nits alone are clean.

Before the first round, read [`FINDING-QUALITY.md`](FINDING-QUALITY.md). Its credible-finding threshold and proportional-remediation rule govern every review, remediation, and judgment in the loop.

Findings move as a **file**, never as prose you retype. Every path, line number, and quotation the reviewer emits reaches the remediating agent byte-identical — transcription is where paths break.

One **defect class** is one violated invariant or required repair wherever it credibly occurs in the reviewed change. The reviewer reports the class once, with every supported or plausible site attached.

A **review** is numbered by its review prompt, `reviews/NN-review-prompt-<slug>.md`, and keeps its files beside it in the **review directory** `reviews/NN-<boundary>/`: one `round-NN/` per round holding its accepted `findings.json` and `remediation.md`, and the **ledger**.

The **ledger** at `<review-dir>/ledger.jsonl` is the loop's memory: one JSON object per finding answered, carrying `round`, `id`, `outcome`, and `summary`. Which findings have recurred, how long each has been open, and whether a fix undid an earlier one are facts to look up there, not things to carry across a ten-minute wait. Keep it one-line-per-finding — work not answering a finding, like a codebase-wide sweep, belongs in `remediation.md`, because an entry with no finding id is one the recurrence lookup cannot read.

Commands here and in the host branches use `$SKILL`: this skill's directory, the folder holding this file, as an absolute path.

## Invoking host

Before the first round, read the host branch for the harness this session runs in:

- Codex: [`CODEX-HOST.md`](CODEX-HOST.md)
- Claude Code: [`CLAUDE-CODE-HOST.md`](CLAUDE-CODE-HOST.md)

The selected branch governs how you wait on the round command and dispatch the remediator for the whole loop. Return here after each host-specific action.

## Gates

Three conditions hand the loop back to the user. Everything else advances into the next round without asking.

- **Design decision** — the remediator returned a finding `deferred`. Surface its analysis as written, in prose: the finding, each option with what it buys and what it costs, and the recommendation with the reasoning behind it. Then wait — the choice is the user's, and their answer is round N+1's input.
- **Round 5 not clean** — round 5's review returned findings. Stop before sending a sixth. Report what survived, and with it the trajectory: findings per round, and the remediator's read on whether the loop was converging. Five rounds of shrinking, credible findings may be a large change still being worked through; five rounds of the same size or progressively less credible variants is churn. The user is deciding whether to keep going, so give them the shape of it rather than the last round alone.
- **Non-convergence** — the remediator reported a reversal, cycle, unchanged restatement, or speculative spiral. Surface its ledger-backed evidence and stop, because another round repeats the state or searches progressively less credible variants. A recurring finding remains convergence only when new evidence exposes a credible supported failure left by the prior repair.

## 1. Pin the review

Establish five things, and resolve each rather than asking:

- **Worktree** — the checkout under review: the one you were given, otherwise the checkout this session runs in. The round command runs from inside it.
- **Boundary** — the scope the review covers, in lowercase kebab case: `implementation`, `phase-2`, `phase-2-fix`. The caller names it; otherwise name it for the scope.
- **Review prompt** — the numbered prompt that aims this review. It must name the spec and the standards files the change is measured against, including directory-scoped ones, and carry the **fixed point** — the commit the diff is measured from — as `base` in its front matter. Use the prompt you were given. Absent, write one first: [`REVIEW-PROMPT.md`](REVIEW-PROMPT.md) covers where it goes, what it carries and when a new prompt supersedes a review.
- **Frame** — what this loop is entitled to judge, fixed at round 1: the behaviour the change introduces, measured against the review prompt's spec and standards. A finding is in frame when it names a line the change introduced or modified, or a requirement the review prompt named that the change left unmet. The task's own artifacts — outline, review prompt, ledger, remediation notes — are the loop's **instruments**: the reviewer reads them to judge the change and reports against the change.
- **Round** — 1 for a new review. A review already under way continues at its latest round: retrying that round's command returns its accepted findings, or finishes the round, and never starts a second reviewer. In a Keylight task, `keylight task status` lists each review the step started with its round and state; otherwise the review directory's highest `round-NN/` is the round. Without a Keylight task or a folder you were given, the review's files live outside the checkout: run `bun "$SKILL/scripts/review.ts" --next-prompt <boundary>` from inside the worktree, and the folder of the path it prints is that `reviews/`, holding the review's prompt and review directory.

A user's choice of reviewer — "use Claude Opus at high effort" — becomes `--harness`, `--model` and `--effort` on round 1, each given only when the user named it. The review keeps the reviewer round 1 pinned; a different reviewer needs a new review prompt.

Done when the prompt file exists with a `base`, and the boundary and round are named. The round command checks the rest: the base resolves, the committed diff is non-empty, and the worktree is clean.

## 2. Run the round

From inside the worktree, run the round command through the selected host branch:

```bash
bun "$SKILL/scripts/review.ts" --boundary "$BOUNDARY" --prompt "$PROMPT" --round "$ROUND"
```

The command chooses how the reviewer runs: in a Rex pane of its own below this session, kept across rounds and closed once clean, or headless outside Rex. In a Keylight workflow it hands the round to Keylight, which keeps the review as the step's evidence. Either way the reviewer continues its conversation from round to round, so it keeps what it already flagged, and the command builds each round's prompt from the review prompt, the previous round's `remediation.md`, and the ledger's recurrences.

Its exit status decides what follows:

- **0** — it prints the path of the round's accepted `findings.json`. Set `$FINDINGS` to it.
- **3** — the reviewer's conversation is confirmed gone. Read [`RECOVERY.md`](RECOVERY.md) and retry this round as it describes.
- **Any other** — the round stays open. Report the command's diagnostic and stop the round. Retry the same command once the cause is fixed; [`CODEX-REVIEWER.md`](CODEX-REVIEWER.md) covers a Codex reviewer's refusals and failures.

Done when the command exited 0 and `$FINDINGS` parses. Never fabricate a round's findings.

## 3. Remediate

A round whose verdict is `clean` has nothing to remediate: go to step 4.

Using the selected host branch, dispatch one remediator sub-agent with the worktree, `$FINDINGS`, the ledger path, and the round number. Point it at the files; its brief is [`REMEDIATOR.md`](REMEDIATOR.md).

Every finding goes to it, whatever its severity — including the ones the reviewer marked `requires_design_decision`, which it analyses rather than repairs. Fixed, rebutted, or deferred all turn on reading the cited code and applying the credible-finding threshold, so each is decided there rather than pre-judged here from the reviewer's prose.

It writes `remediation.md` beside `$FINDINGS`, which is what round N+1 sends back to the reviewer.

Done when `remediation.md` carries an outcome for every id in `findings.json`, every outcome is appended to the ledger, the repository's verification gates pass, every fix is committed, and `git status --short` is empty. A finding left without an outcome is one the loop will report clean over. A round left out of the ledger is invisible to every later recurrence lookup, and the round most often lost is the one before a **gate** — the round whose state a later session has to pick up.

## 4. Judge the round

**Clean** ends the loop — report the rounds spent and what each fixed.

Otherwise check the gates. Two are read off what the remediator returned — a finding it `deferred`, or a report that the loop has stopped settling. The third is the round count.

Absent a gate, start step 2 for round N+1 immediately. After a gate, the user's answer is round N+1's input: record it in the round's `remediation.md` before you start round N+1.

Done when the loop has either ended or entered the next round's step 2. A turn that ends by narrating what the round did is the loop stalling.
