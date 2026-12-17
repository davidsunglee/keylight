# The step progress module owns a step from open to done

One module, `cli/step-progress/`, decides everything that happens to a step between opening and done, in manual and supervised runs alike: the person's answer, a hold and its release, conclusion, tells and their submission attempts. It sits above the task record and the event log. It is the only reader and writer of the event log, and it changes the task record through the record's own write transaction, which the record lends it, so `.keylight.json` stays one file under one lock. Callers name a transition, ask a question or report an observation, and reach the module only through its entrance, which Biome enforces as it does for the viewer (ADR 0008).

The task record may not read the event log. It keeps storage, the lock and task-level facts, and every entry point, the hook process included, loads it, so it imports only settings, documents, config, errors and core. The lock sits beside the record, in `cli/record-lock.ts`, rather than inside the module, because the record takes it on every write and may not import the module.

The module never calls a harness or Rex. Sampling a harness's readiness, starting or resuming a session, submitting a tell, replaying a harness's report files and asking Rex about a pane stay with the runner and the commands, outside the lock. What they learn enters the module as a plain value, and a transition that depends on it refuses if the open step moved on in the meantime. A step's rules can then be tested on real files without a harness, and a slow harness or Rex call never holds the lock.

A step's reviews are kept the same way. The review-loop runtime's lifecycle decides each change to them, and the module binds it to the record's lock. A native reviewer's hooks report through `keylight step event review`, which appends each observation, under the lock, to the review's own log beside the step logs, `.keylight-events/reviews/NN-<boundary>.jsonl`. Only an observation naming the review's current launch or kept pane is kept, and the step's own log never holds the reviewer's events. These checks keep a reviewer's observations from being misattributed: a sub-agent's write, a stale launch, another session, an overwrite or a link does not count. They do not authenticate the sender. The implementing session runs as the same user and can write the task folder, the log and the record, so a process that sets out to forge a review is outside what the log can refuse.

## Considered Options

- **Let the task record read the event log itself.** Rejected: the record already had about 64 public members across six concerns, and would have become the owner of everything, loaded by every entry point.

ADR 0004 still governs how evidence and confirmation finish a step, and ADR 0010 how a hold and automatic completion share the task record lock.
