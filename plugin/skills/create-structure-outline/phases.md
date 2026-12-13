# Phase design

Before dividing the work, trace the finished behavior through the existing code.
Identify which module will own each shared rule and each piece of mutable state.
Reuse the owner's data structures where the meaning and lifetime match.
Similar fields alone are a poor reason to share a type.

Prefer thin vertical slices. Wire the simplest behavior end to end first.
Cross as many layers, services or module boundaries as the behavior needs
to expose integration risks early.
Include the schema, API, UI and tests that the slice needs. Grouping all
schemas together, then all endpoints, then all UI would defer verification.

For example, a sequence for a new editing workflow could be

1. Create the simplest valid record end to end.
2. Edit one field.
3. Show the first validation error.

Make the phases cumulative. For example, editing extends the save path from
creation. If editing outgrows the first implementation, show how that phase
refactors it and removes the superseded path. For temporary code, name the
phase that retires it.

Verify each phase before the next begins. A cohesive structural change can
stand alone when it has a concrete check, such as moving two callers onto
one validator and running both callers' existing tests.
Find the repository's existing type checks, tests, build commands, scripts and skills.
Automate verification wherever possible and reserve manual checks for what remains.
Leave manual verification empty when automation covers the phase.
