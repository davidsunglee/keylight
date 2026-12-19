// The import boundaries biome.json draws around the review-loop runtime and
// the CLI, checked by running Biome with the repository's own configuration
// over files written at the paths each rule names.

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../cli/test/support";

const root = join(import.meta.dir, "..");
const SCRIPTS = "plugin/skills/review-loop/scripts";

const cases: Record<string, { allow?: string[]; deny?: string[] }> = {
  [`${SCRIPTS}/lifecycle.ts`]: {
    allow: ['import type { Review } from "./contracts";'],
    deny: ['import type { RoundWork } from "./drive-round";', 'import { readFileSync } from "node:fs";'],
  },
  [`${SCRIPTS}/contracts.ts`]: {
    deny: ['import type { Conversation } from "./harness";'],
  },
  [`${SCRIPTS}/drive-round.ts`]: {
    allow: ['import { reviewLifecycle } from "./lifecycle";', 'import { publishFindings } from "./findings";'],
    deny: ['import { standaloneStore } from "./standalone-store";', 'import { HEADLESS } from "./harness";'],
  },
  [`${SCRIPTS}/findings.ts`]: {
    allow: ['import { digest } from "./findings-format";'],
    deny: ['import type { ReviewerSession } from "./reviewer-session";', 'import { HEADLESS } from "./harness";'],
  },
  [`${SCRIPTS}/verify-findings.ts`]: {
    allow: ['import { readFindings } from "./findings-format";'],
    deny: ['export { publishFindings } from "./findings";'],
  },
  [`${SCRIPTS}/reviewer-session.ts`]: {
    allow: [
      'import { HEADLESS } from "./harness";',
      'import { nativeCodexArgs } from "./codex-review-policy";',
      'import { observeHook } from "./native-review";',
    ],
    deny: ['import { claudeHeadless } from "./harness/claude";', 'import { reviewLifecycle } from "./lifecycle";'],
  },
  [`${SCRIPTS}/review.ts`]: {
    allow: ['import { standaloneStore } from "./standalone-store";'],
    deny: [
      'import { startProcess } from "./harness/process";',
      'const settings = await import("../../../../cli/settings");',
      'import { subagents } from "../../keylight/briefs";',
      'import MarkdownIt from "markdown-it";',
    ],
  },
  [`${SCRIPTS}/round-command.ts`]: {
    allow: ['import { driveRound } from "./drive-round";'],
  },
  [`${SCRIPTS}/harness/codex.ts`]: {
    allow: ['import { jsonLines } from "./headless";'],
    deny: ['import type { Review } from "../contracts";'],
  },
  [`${SCRIPTS}/harness/nested/probe.ts`]: {
    deny: [
      'import { FINDINGS_SCHEMA } from "../../findings-format";',
      'export { observeHook } from "../../native-review";',
    ],
  },
  "cli/harness/claude.ts": {
    allow: ['import { HEADLESS } from "../../plugin/skills/review-loop/scripts/harness";'],
    deny: ['import { claudeHeadless } from "../../plugin/skills/review-loop/scripts/harness/claude";'],
  },
  "cli/supervised.ts": {
    allow: ['import { reviewDriver } from "./review";'],
    deny: [
      'import { startProcess } from "../plugin/skills/review-loop/scripts/harness";',
      'import { driveRound } from "../plugin/skills/review-loop/scripts/drive-round";',
    ],
  },
  "cli/step-progress/stored.ts": {
    allow: ['import type { Review } from "../../plugin/skills/review-loop/scripts/contracts";'],
  },
  "cli/step-progress/reviews.ts": {
    allow: [
      'import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";',
      'import { unclaimedTells } from "./tell-state";',
    ],
    deny: [
      'import { driveRound } from "../../plugin/skills/review-loop/scripts/drive-round";',
      'export { reviewerSession } from "../../plugin/skills/review-loop/scripts/reviewer-session";',
      'import { hasCleanFindings } from "../../plugin/skills/review-loop/scripts/verify-findings";',
      'const run = await import("../review");',
      'import { splitPane } from "../rex";',
      'import type { RunMode } from "../run";',
    ],
  },
  "cli/evidence.ts": {
    allow: [
      'import { hasCleanFindings } from "../plugin/skills/review-loop/scripts/verify-findings";',
      'import { REX_SESSION_VARS } from "../plugin/skills/review-loop/scripts/harness/rex-env";',
    ],
    deny: ['import { publishFindings } from "../plugin/skills/review-loop/scripts/findings";'],
  },
  "cli/rex.ts": {
    allow: ['import { openPane } from "../plugin/skills/review-loop/scripts/harness";'],
    deny: [
      'import { openPane } from "../plugin/skills/review-loop/scripts/harness/rex";',
      'import { reviewerSession } from "../plugin/skills/review-loop/scripts/reviewer-session";',
    ],
  },
  [`${SCRIPTS}/native-review.ts`]: {
    allow: ['import { readTopLevelHook } from "./harness";', 'import { tellCarrier } from "./harness";'],
    deny: ['import { readTopLevelHook } from "./harness/hooks";', 'import { reviewLifecycle } from "./lifecycle";'],
  },
  [`${SCRIPTS}/codex-review-policy.ts`]: {
    allow: ['import { CODEX_QUESTION_TOOL_OFF } from "./harness";'],
    deny: [
      'import { HEADLESS } from "./harness";',
      'import { CODEX_QUESTION_TOOL_OFF } from "./harness/codex";',
      'import { readConfig } from "../config";',
    ],
  },
  [`${SCRIPTS}/review-hook.ts`]: {
    allow: ['import { observeHook } from "./native-review";'],
    deny: [
      'import { driveRound } from "./drive-round";',
      'import { reviewLifecycle } from "./lifecycle";',
      'import { standaloneStore } from "./standalone-store";',
    ],
  },
  "cli/step-progress/tell-state.ts": {
    allow: ['import type { TellHistory } from "./tells";'],
    deny: ['import { appendObservation } from "./log";', 'import { lendSnapshot } from "../record";'],
  },
  "cli/hooks.ts": {
    allow: ['import { logReviewObservations } from "./step-progress";'],
    deny: [
      'import { recipientTellState } from "./step-progress/tell-state";',
      'import { passToReviewer } from "./step-progress/mid-turn";',
      'import { observeHook } from "../plugin/skills/review-loop/scripts/native-review";',
    ],
  },
  [`${SCRIPTS}/harness/rex.ts`]: {
    deny: ['import { nativeCodexArgs } from "../codex-review-policy";'],
  },
  "cli/review.ts": {
    allow: [
      'import { stepHarness } from "./harness";',
      'import type { Review } from "../plugin/skills/review-loop/scripts/contracts";',
      'import { runRound } from "../plugin/skills/review-loop/scripts/round-command";',
    ],
    deny: [
      'import { reviewerSession } from "../plugin/skills/review-loop/scripts/reviewer-session";',
      'import { driveRound } from "../plugin/skills/review-loop/scripts/drive-round";',
      'import { stepReviews } from "./step-progress/reviews";',
    ],
  },
  "cli/step-progress/log.ts": {
    allow: ['import type { ReviewerObservation } from "../../plugin/skills/review-loop/scripts/contracts";'],
    deny: [
      'import { openPane } from "../rex";',
      'import { recordHook } from "../hooks";',
      'import { observeHook } from "../../plugin/skills/review-loop/scripts/native-review";',
    ],
  },
  "cli/run.ts": {
    deny: ['import { runRound } from "../plugin/skills/review-loop/scripts/round-command";'],
  },
  "cli/commands/step.ts": {
    deny: [
      'import type { RoundArgs } from "../../plugin/skills/review-loop/scripts/round-command";',
      'export * from "../../plugin/skills/review-loop/scripts/lifecycle";',
    ],
  },
  "cli/future/nested.ts": {
    allow: ['import { taskSteps } from "../step-progress";'],
    deny: [
      'import type { StoredProgress } from "../step-progress/stored";',
      'import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";',
    ],
  },
};

interface Diagnostic {
  category: string;
  location: { path: string; start: { line: number } };
}

test("biome.json keeps the review-loop runtime self-contained and its consumers on their entrances", async () => {
  using tree = tempDir();
  const config = JSON.parse(readFileSync(join(root, "biome.json"), "utf8"));
  delete config.$schema;
  config.vcs = { enabled: false };
  writeFileSync(join(tree.path, "biome.json"), JSON.stringify(config));
  const expected = new Set<string>();
  for (const [file, { allow = [], deny = [] }] of Object.entries(cases)) {
    const path = join(tree.path, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [...allow, ...deny, ""].join("\n"));
    for (let i = 1; i <= deny.length; i++) expected.add(`${file}:${allow.length + i}`);
  }

  const report = join(tree.path, "diagnostics.json");
  const lint = Bun.spawn(
    [
      join(root, "node_modules", ".bin", "biome"),
      "lint",
      "--only=style/noRestrictedImports",
      "--max-diagnostics=none",
      "--reporter=json",
      `--reporter-file=${report}`,
      ".",
    ],
    { cwd: tree.path, stdout: "ignore", stderr: "pipe" },
  );
  const [code, stderr] = await Promise.all([lint.exited, new Response(lint.stderr).text()]);
  expect(code, stderr).toBe(1);
  expect(await Bun.file(report).exists(), stderr).toBe(true);
  const { diagnostics } = (await Bun.file(report).json()) as { diagnostics: Diagnostic[] };
  const refused = new Set(
    diagnostics
      .filter(({ category }) => category === "lint/style/noRestrictedImports")
      .map(({ location }) => `${location.path}:${location.start.line}`),
  );
  expect(refused).toEqual(expected);
}, 30_000);
