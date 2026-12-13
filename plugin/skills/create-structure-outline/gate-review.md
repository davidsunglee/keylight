Ensure the structure outline is:
1. Internally consistent and coherent
2. Aligned with and representative of the decisions in the technical design and ticket except where explicitly superseded; let me know if any decision is not reflected
3. In conformance with AGENTS.local.md and biased towards autonomous execution (convert manual automation steps to automated where possible; let me know where not possible). Commit at phase boundaries and after review remediation.
4. Trace the finished design across all phases. Where would a rule or mutable state have two owners, a data structure or processing pass be redundant, or a temporary path survive its replacement? Fix those overlaps in the phases responsible.
