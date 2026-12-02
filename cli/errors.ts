// The failures a command reports as `keylight: <message>` with a `Next:` line.
// Kept apart from everything else so the dispatcher loads nothing to know them.

/** A request the task's state or the checkout cannot satisfy. */
export class TaskError extends Error {}

/** Settings that cannot be used as written. */
export class ConfigError extends Error {}
