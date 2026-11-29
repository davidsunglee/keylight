# Each step starts a new session

Every session step runs in its own session, and the documents in the task folder are the only context passed from one step to the next. One long session across the workflow was the alternative; separate sessions keep each step's context small and focused, let each step use its own harness, model and effort, and make every hand-off a document a person can read and correct. A session is resumed only to return to the same step.
