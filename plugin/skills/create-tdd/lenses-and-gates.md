# Lenses and gates

Rules for any session that writes or revises a TDD.

## Lenses

The **lenses** are the design principles in `CODING_STANDARDS.md` at the repository root. Read the file at the start of the session.

- For each question you put to the user, apply every lens to your recommendation and write out its guidance.
- For each change you make to the design, check it against every lens.
- A repository without that file has no lenses: say so once, in your first message.

## The ticket's decisions stand

Reflect every decision in the ticket in the design. Reopen one only when analysis or research gives a reason, and name the reason.

## Gates

A **gate** delivers a message from the user at a set point in the session. You run a command, and what it prints is the user's message for that moment, delivered now instead of typed.

| Gate | Command | Run it when |
| --- | --- | --- |
| System design | `keylight step gate tdd system-design` | the System Design is settled, or you have changed it |
| Risks | `keylight step gate tdd risks` | the Program Design is settled, or you have changed it |
| Naming | `keylight step gate tdd naming` | the Risks gate is complete |
| File layout | `keylight step gate tdd file-layout` | the Naming gate is complete |
| Program design | `keylight step gate tdd program-design` | the File layout gate is complete |

The last four are the **Program Design gates**. Run them in table order. Fetch one message at a time, one command each. A gate is complete when you've answered every point and incorporated its fixes into the document. Only then fetch the next message.

When both sections change, run the system-design gate first. Run each gate once per revision. A Program Design gate's own fixes belong to the revision under way. A later change to a reviewed section requires a fresh check.

1. Carry out the gate's message in full, exactly as if the user had sent it. Fix any issues you can resolve in the document.
2. **Report each point in your response for this turn, even when finishing.** Give the finding, any fix and any remaining concern. Include checks that found no issue. Group related points if each outcome stays clear. Report the Program Design gates together, each under its own heading, in the order run.
3. If a finding calls for a user decision, present the report so far, ask one question and wait. Resolve it, then run the gates that remain.

Report each gate result once. If the user simply approves a reviewed section, move on without rerunning the gate or repeating its report.
