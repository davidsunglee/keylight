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
| Program design | `keylight step gate tdd program-design` | the Program Design is settled, or you have changed it |

When both sections change, run the system-design gate first. Run each gate once per revision. A later change to a reviewed section requires a fresh check.

1. Carry out the gate's message in full, exactly as if the user had sent it. Fix any issues you can resolve in the document.
2. **Report each point in your response for this turn, even when finishing.** Give the finding, any fix and any remaining concern. Include checks that found no issue. Group related points if each outcome stays clear.
3. If a finding calls for a user decision, present the report, ask one question and wait. Resolve it before continuing or closing.

Report each gate result once. If the user simply approves a reviewed section, move on without rerunning the gate or repeating its report.
