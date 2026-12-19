Ensure the structure outline is:
1. Internally consistent and coherent
2. Aligned with and representative of the decisions in the technical design and ticket except where explicitly superseded; let me know if any decision is not reflected
3. In conformance with AGENTS.local.md and biased towards autonomous execution (convert manual automation steps to automated where possible; let me know where not possible). Commit at phase boundaries and after review remediation.
4. Free of redundant work once all phases are complete. Trace each changed behavior across phases. Look for parallel paths implementing the same logic, competing owners of a rule or mutable state, redundant data structures or processing passes, and temporary code left behind. Fix redundancy in the phases responsible. Keep independent decisions separate even when their values match, and preserve checks that serve different purposes.
5. Faithful to the technical design's file layout: each split it marks as move-only is a commit of its own that changes nothing else. Let me know where a split is planned differently.
