---
name: iterate-structure-outline
description: Revise an existing structure outline from feedback.
disable-model-invocation: true
---

# Iterate Structure Outline

You are iterating on an existing structure outline document based on user feedback.

## Input

- Read [`../keylight/TASKS.md`](../keylight/TASKS.md), then run `keylight task show` to find the task folder and the structure outline in it.
- Optionally, a ticket file path containing comments with feedback

## Initial Check

If the user calls this with no instructions or feedback, ask them for their feedback:

```
I'm ready to iterate on the structure outline. What feedback or changes would you like me to incorporate? For example:
- Phase reorganization
- Scope changes (add/remove items)
- Answers to open questions
- Additional context or requirements
```

Then wait for the user's feedback before proceeding.

## Steps

1. **Read all input documents FULLY**:
   - Read in full, never a partial range: the structure outline and all prior artifacts (`ticket.md` or `task.md`, research, PRD/TDD if present)
   - Understand the current state of the codebase from research findings
   - Review all design decisions and patterns to follow

2. **Check for related task content**:
   - Read all relevant files in the task directory, including the structure outline, research documents, and ticket
   - Read relevant files mentioned in the task files

3. **If the user gives any input**:
   - DO NOT just accept the correction blindly
   - Spawn research tasks to verify the information if needed
   - Read the specific files/directories they mention
   - Only proceed once you've verified the facts yourself

4. **Dispatch sub-agents for follow-up research** (if needed), as [`../keylight/SUBAGENTS.md`](../keylight/SUBAGENTS.md) describes:

   - **codebase-locator**: Find additional files if needed
   - **codebase-analyzer**: Deep-dive on specific implementations
   - **codebase-pattern-finder**: Find more examples of patterns
   - **web-search-researcher**: Research external best practices


5. **Process the feedback**:
   - Before revising phases, read [Phase design](../create-structure-outline/phases.md). Reorganize phases as requested, keeping each independently verifiable and crossing multiple layers or module boundaries wherever feasible.
   - If user requested scope changes: Update "What we're not doing" and phase contents
   - If user answered open questions: Remove from open questions and incorporate into plan
   - Keep the same YAML frontmatter and format

6. **Update document** (if changes needed):
   - Update the document at the same `docPath`
   - Reorganize phases as needed
   - Update file changes within phases
   - Update validation approaches
   - Remove answered questions from "Open Questions"

7. **Run the gate** when you changed the document: `keylight step gate structure-outline review`. What it prints is a message from the user, delivered now instead of typed. Carry it out in full, exactly as if they had sent it, and fix what it turns up in the outline.

8. **Update the user**
   - Respond with your report on each point of the gate's message, then [`../create-structure-outline/final-answer.md`](../create-structure-outline/final-answer.md) exactly. Do not add a summary or other information.

## Document Precedence

When documents conflict, the most recent document wins:
**structure outline > TDD > PRD > research > ticket**

<guidance>
## Phase changes should be concise but clear

The goal of this document is to be concise and human readable.
Be tasteful and thoughtful about how and where you include code snippets, and prefer highlighting signature changes rather than entire code blocks, unless the user explicitly asks for them. The structure outline is our "c header files", the plan will include the function definitions.


## Phase Validation Design

Not every phase requires manual validation, don't put steps for manual validation just to have them.

There's a good chance that if a phase cannot be manually checked, its either too small
or not vertical enough. The goal of manual validation is to avoid getting to the end of a 1000+ line
code change and then having to figure out which part went wrong.

Automated testing is always better than manual testing - be thoughtful based on your knowledge
of the codebase and testing patterns, and be clear about which tests are manual versus automated.

Each phase's `#### Review` follows the review rule in [`../create-structure-outline/SKILL.md`](../create-structure-outline/SKILL.md).
</guidance>
