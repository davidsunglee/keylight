---
name: open-pr
description: Open or update the pull request for the current task with a concise, visual description.
disable-model-invocation: true
---

# Open a Pull Request

Open or update the pull request for the current task with a concise description that helps a reviewer understand why the change exists and the shape of the implementation.

## Workflow

1. Read the description template: [`pr-description-template.md`](pr-description-template.md)

2. Identify or create the pull request:
   - If `gh` is missing or signed out, stop and tell the user. Do not work around it.
   - Check the current branch for a PR with `gh pr view --json url,number,title,state,baseRefName,headRefName 2>/dev/null`.
   - If no PR exists, inspect `git status --short --branch` and the commits on the current branch.
   - Commit task-related changes when needed, push the branch with an upstream, and create a PR for it. Follow the repository's git safety protocol.
   - Ask the user to select a PR only when the current branch has no relevant work and there is no safe current-branch PR to create.

3. Gather only the context needed to explain the change:
   - Read [`../keylight/TASKS.md`](../keylight/TASKS.md), then run `keylight task show` to find the task folder. Read the ticket and any relevant task documents.
   - Read the complete PR diff and enough surrounding code to understand behavior and ownership.
   - When the task has a structure outline or a decisions document, compare the diff with it phase by phase and list each place the implementation departs from it. The list goes in the completion report, never in the PR body.
   - Use `gh pr view` to collect PR metadata and changed files.
   - Read [`../show-me/SKILL.md`](../show-me/SKILL.md) for the visual-outline conventions used in the PR body.

4. Write the PR description using the template:
   - Keep **Why the change** to exactly one sentence.
   - Keep **Special things to note** to 1-3 bullets. Prioritize reviewer warnings, migrations, compatibility constraints, deliberate omissions, or surprising decisions. Write `- None.` when there are no special considerations.
   - Make **Change outline** a compact, `show-me`-inspired structural view rather than prose or a file-by-file changelog.
   - Include only the views that help explain this PR:
     - SQL table and endpoint contract changes, plus pseudocode for business logic.
     - Key data structure and type changes.
     - A shallow file tree showing changed responsibilities.
     - React component tree changes, including important hooks, state, and package boundaries.
     - Call-tree, call-stack, control-flow, or data-flow changes.
   - Prefer `diff` blocks when showing changes to an existing shape. Show the complete target shape when most of it is new or diff notation would obscure ownership or order.
   - Keep each view focused on the calls, files, fields, components, and boundaries a reviewer needs. Omit categories that did not change.
   - Open the body with a line of links only when there is one a reviewer can open: the ticket, or a document published where they can reach it. Leave out task-folder paths and viewer addresses, which work on this machine only.
   - Keep the body to the template: no walkthrough artifacts, exhaustive implementation narratives, verification checklists, changelog text, or plan-deviation sections.

5. Save and publish the description:
   - Save it as `pr-description.md` in the task folder. When no task is linked, use a temporary file.
   - Update the PR with `gh pr edit {number} --body-file {output-path}`.
   - Confirm the update succeeded.

6. Report completion with exactly this, filling in the saved description's link from `keylight viewer url <path>`:

   ```markdown
   ### Status

   - PR: [#{number} - {title}]({pr_url})
   - Description saved: <link>
   - Ticket: [{TICKET_ID}]({ticket_url}) (if applicable)

   ### Summary

   [2-3 sentence summary of what the PR does and key implementation decisions]

   ### Files Changed

   - `{file_path}` - [brief description]
   - ...

   ### Deviations from the Outline

   [The departures listed in step 3, or "No outline found" / "Implemented as outlined"]

   ### Next Steps

   The PR description has been updated at [pr_url].
   ```

Always read and follow [`pr-description-template.md`](pr-description-template.md). Do not expand the PR body beyond that template.

Write as one human talking to another: avoid jargon and slang, and use simple, coherent, concise language.
