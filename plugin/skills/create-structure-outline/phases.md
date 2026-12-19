# Phase design

Before dividing the work, trace the finished behavior through the existing code.
Identify which module will own each shared rule and each piece of mutable state.
Reuse the owner's data structures where the meaning and lifetime match.
Share a rule when its uses must change together. Keep independently chosen
limits and similarly shaped data with different meanings separate. Preserve
checks with distinct purposes, such as immediate UI feedback and server
enforcement.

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

Give each move-only split its own phase. Where the technical design's File layout
marks a split as moving code unchanged, plan a phase that only moves it, ahead of
the phase that changes the moved code. Its check is the moved code's existing
tests, passing unchanged.

Verify each phase before the next begins. A cohesive structural change can
stand alone when it has a concrete check, such as moving two callers onto
one validator and running both callers' existing tests.
Find the repository's existing type checks, tests, build commands, scripts and skills.
Automate verification wherever possible and reserve manual checks for what remains.
Leave manual verification empty when automation covers the phase.

Before writing or revising the outline, walk through the proposed phases
together. If two paths would duplicate a decision, maintain competing
copies of state or repeat work, adjust the phase that introduces the overlap.
