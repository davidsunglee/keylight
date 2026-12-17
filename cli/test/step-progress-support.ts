// A task whose steps run real evidence checks, for tests of the step progress
// module through its entrance.

import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TaskRecord } from "../record";
import { loadSettings } from "../settings";
import type { TellTarget } from "../step-progress";
import { type RecordWithSteps, withSteps } from "./run-support";
import { tempDir } from "./support";

const WORKFLOW = [
  "defaults: { workflow: two }",
  "workflows:",
  "  two: { description: A test workflow., steps: [research, tdd, implement-outline] }",
  "  one: { description: A shorter workflow., steps: [tdd] }",
  "",
].join("\n");

/**
 * A check that marks its start and passes once `checked` appears, or fails
 * once `failed` does, so another process can act in between.
 */
const MARKED_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  "touch checking",
  "for i in $(seq 1 400); do test -f checked && exit 0; test -f failed && exit 1; sleep 0.025; done",
  "exit 1",
];
const REVISION_CHECK = [
  'cd "$KEYLIGHT_TASK_FOLDER"',
  'test -f revision || { echo "revision is missing" >&2; exit 1; }',
];

const indent = (lines: string[]) => lines.join("\n        ");

/**
 * A task "demo" in a fresh folder whose research step's check waits at a
 * marker and whose tdd step's check wants a revision file, with both
 * documents written. A marked implementation runs in the checkout and its
 * check waits at the marker too.
 */
export function task({ markedImplementation = false } = {}) {
  const dir = tempDir();
  const folder = join(dir.path, "task");
  const configDir = join(dir.path, "config");
  mkdirSync(folder);
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, "config.yaml"),
    [
      `${WORKFLOW}steps:`,
      `  research:\n    check: |\n        ${indent(MARKED_CHECK)}`,
      `  tdd:\n    check: |\n        ${indent(REVISION_CHECK)}`,
      markedImplementation
        ? `  implement-outline:\n    in: checkout\n    check: |\n        ${indent(MARKED_CHECK)}`
        : "",
      "",
    ].join("\n"),
  );
  writeFileSync(join(folder, "02-research-demo.md"), "# Research\n");
  writeFileSync(join(folder, "03-tdd-demo.md"), "# TDD\n");
  const settings = loadSettings(configDir);
  TaskRecord.create(folder, { workflow: "two", profile: "claude", checkout: dir.path }, settings);
  /** Another instance of the task's record, as a second process opens it. */
  const open = (): RecordWithSteps => withSteps(TaskRecord.open(folder)!, settings);
  return { folder, configDir, open, [Symbol.dispose]: () => dir[Symbol.dispose]() };
}

export const PANE = "block:runner";

/** `name` opened by a supervised runner in PANE, in a codex session "thread", with the target of its launch "a". */
export function supervisedStep(record: RecordWithSteps, name: string): TellTarget {
  const { since } = record.takeRunner(PANE, () => null);
  record.openStep(name, { harness: "codex", id: "thread" }, { pane: PANE });
  return { step: name, occurrence: record.step(name)!.occurrence!, session: "thread", pane: PANE, since, launch: "a" };
}

/** Finishes `name` as a manual run does, through its evidence check, whose evidence the test has put in place. */
export function finish(record: RecordWithSteps, name: string) {
  const step = record.progress(name);
  const checked = step.checkEvidence(record.step(name)?.occurrence);
  if ("problem" in checked) throw new Error(checked.problem);
  expect(step.finish(checked.token)).toBe(true);
}

export function acceptTell(record: RecordWithSteps, target: TellTarget, words: string) {
  const step = record.progress(target.step);
  const route = step.tellTarget();
  if (route.via !== "live") throw new Error(`${target.step} would resume`);
  return step.acceptTell(route.token, words, target);
}

export function claimSubmission(record: RecordWithSteps, target: TellTarget) {
  const step = record.progress(target.step);
  return step.claimSubmission(step.tellTarget().token, target);
}
