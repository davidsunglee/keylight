Will any of our decisions introduce:
1. Material performance regressions from a memory or runtime perspective? Do the gains from these decisions outweigh the performance drawbacks? Are there any decisions we should reconsider in light of this?
2. Independent lanes of processing that should be routed through a new or existing deep module for maintainability?
3. Redundant data structures rather than reuse or extend an existing one?

Assess each of these across the whole system, not only the code this design touches. Follow every flow that runs through something we change from end to end, and compare against the modules and data structures that already exist.
