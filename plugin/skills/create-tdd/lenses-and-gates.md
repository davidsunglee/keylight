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
| File layout | `keylight step gate tdd file-layout` | the agreed names are in the design |
| Program design | `keylight step gate tdd program-design` | the File layout gate is complete |

The last four are the **Program Design gates**. Run the gates in table order, one command at a time. Answer every point and apply agreed fixes before fetching the next message.

- **Naming:** Show the proposed renames, or say which names you'd keep. Always ask the user to review the names and **wait**. Apply the agreed names and resume at File layout.
- **System design and Program design:** Ask for approval of the section and wait.
- **Risks and File layout:** Pause only when a finding needs a user decision. Ask one question and wait.

**Report each gate once**, under its own heading. Cover every point, including clean checks, fixes and remaining concerns.

- At naming review, report **Risks** and **Naming**.
- At Program Design approval, report only **File layout** and **Program design**.
- If you pause earlier for a decision, report what you have so far and skip those points later.

Run each gate once per revision. Feedback during a gate belongs to that revision. Once settled, continue with the next gate. A later change to a reviewed section requires a fresh check.
