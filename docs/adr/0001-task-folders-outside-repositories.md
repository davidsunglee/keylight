# Task folders live outside every repository

A task's documents live in a task folder under one central artifact root, not in the repository, so they outlive task worktrees, are shared by every checkout working on the task, and can be backed up as a unit. Each checkout reaches the folder through a task link, which is excluded through the repository's `info/exclude` rather than `.gitignore`, so nothing about keylight is ever committed to a repository it works in.

## Consequences

Sessions write outside their checkout, so each harness must be granted the artifact root, and a program handed an output path needs the task folder's real path rather than the task link.
