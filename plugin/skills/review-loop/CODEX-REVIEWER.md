# Codex reviewer — refusals and failures

Reference for [`SKILL.md`](SKILL.md) step 2, when a round with a Codex reviewer fails or refuses to start. The round command launches, restricts and resumes the reviewer itself; this covers what its diagnostics mean and what clears them. Every failure leaves the round open, and retrying the same command resumes the same conversation.

Each launch keeps a log beside the round's findings, at `round-NN/reviewer-<launch>.log`. A diagnostic that ends in `Log:` names it.

## Refusals before launch

The command verifies the reviewer's restrictions with Codex itself before every start or resume, and refuses rather than run a reviewer it cannot confine.

| Diagnostic | Cause | What clears it |
| --- | --- | --- |
| `Cannot verify read-only, never-approval reviewer execution…` | `codex app-server --print-startup-config` reports managed requirements, which can replace the reviewer's sandbox or approval policy. | Run on a host without managed Codex requirements, or use a Claude reviewer. |
| `Cannot verify the reviewer policy…` | That startup report failed. | Update Codex. |
| `Cannot verify the reviewer's system command rules…` | `/etc/codex/rules` holds a loadable rule, or cannot be read. System rules stay active even with `--ignore-rules`, and run matching commands outside the sandbox. | Remove the rule, or use a Claude reviewer. |
| `Cannot verify that the reviewer has no enabled MCP servers…` | An inherited MCP server stayed enabled after the command disabled it, or Codex's configuration could not be read. | Fix the server's entry in the user's or project's Codex configuration. |
| `… has Codex command rules in .codex/rules …` | In Rex only: the checkout ships project command rules, which a native reviewer that trusts the checkout would run outside its sandbox. | Use a Claude reviewer, or review outside Rex. |

## A headless round that fails

Outside Rex the reviewer is one `codex exec` process per round: read-only sandbox, approvals never, `--ignore-rules`, no apps, plugins, hooks or notify command, and the findings schema as its output schema. Each later round resumes the recorded conversation by id.

- **The reviewer exited with a status** — the log's tail carries the reason: sign-in expired, a model the account cannot use, or a model error. Sign-in lives in the user's `auth.json`, so an interactive `codex` run repairs it.
- **It returned no findings, or a different conversation** — the process ended without a schema-valid result, or Codex forked the conversation. Read the log before retrying.

## A native round that stalls

In Rex the reviewer is an interactive Codex in its own pane, under a private Codex home for the review: a link to the user's `auth.json`, and a `config.toml` that only trusts the checkout. The model can write only in a private directory for its launch, and submits findings by writing the file the round's prompt names.

- **Startup warnings** — the pane shows two: embedded mode, and the bypass of hook trust for the review's own hooks. Any other warning is Codex's own report on the user's setup.
- **A turn ends without findings** — the reviewer wrote them some other way, such as with a shell command. The round sends one reminder to the pane; when the next turn also misses, the round stops and says so. Retrying the round resumes the conversation in a new pane.
- **Sign-in fails in the pane** — the link to `auth.json` points at the user's Codex home; an interactive `codex` run outside the review repairs it.
