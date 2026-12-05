# A step is finished by its evidence, and an interactive step by its person too

A step counts as done only when its evidence is on disk: its document exists, its phases are all marked done, or its check passes. A document on disk does not prove an interactive step is finished, because its skill writes a skeleton early, so when an interactive session ends the runner also asks the person whether the step is complete. Trusting the session's exit, or the model's claim, was the alternative.

A supervised autonomous session delivers explicitly. The runner also checks
the evidence at conclusion. An operation can fail after a step has created local evidence,
such as a saved PR description waiting to be published. A clean exit before
delivery leaves the step open for the supervisor to act on. The supervisor
can still finish it with an affirmative answer once its evidence is present.
