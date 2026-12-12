# Phase design

Wire the simplest behavior end to end in the first phase and verify it.
Add functionality incrementally, keeping each phase a thin vertical slice.
Cross as many layers, services or module boundaries as the behavior needs
to expose integration risks early.
Include the schema, API, UI and tests that the slice needs. Grouping all
schemas together, then all endpoints, then all UI would defer verification.

For example, a sequence for a new editing workflow could be

1. Create the simplest valid record end to end.
2. Edit one field.
3. Show the first validation error.

Adapt the sequence to the work. Every phase must be verifiable before the next begins.
Find the repository's existing type checks, tests, build commands, scripts and skills.
Automate verification wherever possible and reserve manual checks for what remains.
