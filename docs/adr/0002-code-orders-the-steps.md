# Code decides the order of steps

`keylight task run` is a plain loop: start a step, wait for it to end, check its evidence, start the next. No model chooses which step comes next or whether to skip one; a model works inside a single step only. This keeps a workflow predictable and resumable, at the cost of not letting an agent adapt the sequence to the work.
