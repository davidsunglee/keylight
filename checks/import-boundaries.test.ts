// The import boundaries biome.json draws around the review-loop runtime and
// the CLI, checked by running Biome with the repository's own configuration
// over files written at the paths each rule names.

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../cli/test/support";

const root = join(import.meta.dir, "..");
const SCRIPTS = "plugin/skills/review-loop/scripts";

interface Case {
  file: string;
  code: string;
  allowed: boolean;
}

const cases: Case[] = [
  { file: `${SCRIPTS}/lifecycle.ts`, code: 'import type { Review } from "./contracts";', allowed: true },
  { file: `${SCRIPTS}/lifecycle.ts`, code: 'import type { RoundWork } from "./drive-round";', allowed: false },
  { file: `${SCRIPTS}/lifecycle.ts`, code: 'import { readFileSync } from "node:fs";', allowed: false },
  { file: `${SCRIPTS}/contracts.ts`, code: 'import type { Conversation } from "./harness";', allowed: false },
  { file: `${SCRIPTS}/drive-round.ts`, code: 'import { reviewLifecycle } from "./lifecycle";', allowed: true },
  { file: `${SCRIPTS}/drive-round.ts`, code: 'import { publishFindings } from "./findings";', allowed: true },
  { file: `${SCRIPTS}/drive-round.ts`, code: 'import { standaloneStore } from "./standalone-store";', allowed: false },
  { file: `${SCRIPTS}/drive-round.ts`, code: 'import { HEADLESS } from "./harness";', allowed: false },
  { file: `${SCRIPTS}/findings.ts`, code: 'import { digest } from "./findings-format";', allowed: true },
  {
    file: `${SCRIPTS}/findings.ts`,
    code: 'import type { ReviewerSession } from "./reviewer-session";',
    allowed: false,
  },
  { file: `${SCRIPTS}/findings.ts`, code: 'import { HEADLESS } from "./harness";', allowed: false },
  { file: `${SCRIPTS}/verify-findings.ts`, code: 'import { readFindings } from "./findings-format";', allowed: true },
  { file: `${SCRIPTS}/verify-findings.ts`, code: 'export { publishFindings } from "./findings";', allowed: false },
  { file: `${SCRIPTS}/reviewer-session.ts`, code: 'import { HEADLESS } from "./harness";', allowed: true },
  {
    file: `${SCRIPTS}/reviewer-session.ts`,
    code: 'import { claudeHeadless } from "./harness/claude";',
    allowed: false,
  },
  { file: `${SCRIPTS}/reviewer-session.ts`, code: 'import { reviewLifecycle } from "./lifecycle";', allowed: false },
  { file: `${SCRIPTS}/review.ts`, code: 'import { standaloneStore } from "./standalone-store";', allowed: true },
  { file: `${SCRIPTS}/round-command.ts`, code: 'import { driveRound } from "./drive-round";', allowed: true },
  { file: `${SCRIPTS}/review.ts`, code: 'import { startProcess } from "./harness/process";', allowed: false },
  { file: `${SCRIPTS}/review.ts`, code: 'const settings = await import("../../../../cli/settings");', allowed: false },
  { file: `${SCRIPTS}/review.ts`, code: 'import { subagents } from "../../keylight/briefs";', allowed: false },
  { file: `${SCRIPTS}/review.ts`, code: 'import MarkdownIt from "markdown-it";', allowed: false },
  { file: `${SCRIPTS}/harness/codex.ts`, code: 'import { jsonLines } from "./headless";', allowed: true },
  { file: `${SCRIPTS}/harness/codex.ts`, code: 'import type { Review } from "../contracts";', allowed: false },
  {
    file: `${SCRIPTS}/harness/nested/probe.ts`,
    code: 'import { FINDINGS_SCHEMA } from "../../findings-format";',
    allowed: false,
  },
  {
    file: "cli/harness/claude.ts",
    code: 'import { HEADLESS } from "../../plugin/skills/review-loop/scripts/harness";',
    allowed: true,
  },
  {
    file: "cli/harness/claude.ts",
    code: 'import { claudeHeadless } from "../../plugin/skills/review-loop/scripts/harness/claude";',
    allowed: false,
  },
  {
    file: "cli/supervised.ts",
    code: 'import { startProcess } from "../plugin/skills/review-loop/scripts/harness";',
    allowed: false,
  },
  {
    file: "cli/step-progress/stored.ts",
    code: 'import type { Review } from "../../plugin/skills/review-loop/scripts/contracts";',
    allowed: true,
  },
  {
    file: "cli/step-progress/reviews.ts",
    code: 'import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";',
    allowed: true,
  },
  {
    file: "cli/step-progress/reviews.ts",
    code: 'import { driveRound } from "../../plugin/skills/review-loop/scripts/drive-round";',
    allowed: false,
  },
  {
    file: "cli/step-progress/reviews.ts",
    code: 'export { reviewerSession } from "../../plugin/skills/review-loop/scripts/reviewer-session";',
    allowed: false,
  },
  {
    file: "cli/step-progress/reviews.ts",
    code: 'import { hasCleanFindings } from "../../plugin/skills/review-loop/scripts/verify-findings";',
    allowed: false,
  },
  { file: "cli/step-progress/reviews.ts", code: 'const run = await import("../review");', allowed: false },
  { file: "cli/step-progress/reviews.ts", code: 'import { splitPane } from "../rex";', allowed: false },
  { file: "cli/step-progress/reviews.ts", code: 'import type { RunMode } from "../run";', allowed: false },
  {
    file: "cli/evidence.ts",
    code: 'import { hasCleanFindings } from "../plugin/skills/review-loop/scripts/verify-findings";',
    allowed: true,
  },
  {
    file: "cli/evidence.ts",
    code: 'import { REX_SESSION_VARS } from "../plugin/skills/review-loop/scripts/harness/rex-env";',
    allowed: true,
  },
  {
    file: "cli/evidence.ts",
    code: 'import { publishFindings } from "../plugin/skills/review-loop/scripts/findings";',
    allowed: false,
  },
  {
    file: "cli/rex.ts",
    code: 'import { openPane } from "../plugin/skills/review-loop/scripts/harness";',
    allowed: true,
  },
  {
    file: "cli/rex.ts",
    code: 'import { openPane } from "../plugin/skills/review-loop/scripts/harness/rex";',
    allowed: false,
  },
  {
    file: "cli/rex.ts",
    code: 'import { reviewerSession } from "../plugin/skills/review-loop/scripts/reviewer-session";',
    allowed: false,
  },
  { file: `${SCRIPTS}/native-review.ts`, code: 'import { readTopLevelHook } from "./harness";', allowed: true },
  { file: `${SCRIPTS}/native-review.ts`, code: 'import { readTopLevelHook } from "./harness/hooks";', allowed: false },
  { file: `${SCRIPTS}/native-review.ts`, code: 'import { reviewLifecycle } from "./lifecycle";', allowed: false },
  { file: `${SCRIPTS}/codex-review-policy.ts`, code: 'import { HEADLESS } from "./harness";', allowed: false },
  { file: `${SCRIPTS}/review-hook.ts`, code: 'import { observeHook } from "./native-review";', allowed: true },
  { file: `${SCRIPTS}/review-hook.ts`, code: 'import { driveRound } from "./drive-round";', allowed: false },
  { file: `${SCRIPTS}/review-hook.ts`, code: 'import { reviewLifecycle } from "./lifecycle";', allowed: false },
  { file: `${SCRIPTS}/review-hook.ts`, code: 'import { standaloneStore } from "./standalone-store";', allowed: false },
  { file: `${SCRIPTS}/native-review.ts`, code: 'import { tellCarrier } from "./harness";', allowed: true },
  { file: `${SCRIPTS}/native-review.ts`, code: 'import { reviewLifecycle } from "./lifecycle";', allowed: false },
  { file: "cli/step-progress/tell-state.ts", code: 'import type { TellHistory } from "./tells";', allowed: true },
  { file: "cli/step-progress/tell-state.ts", code: 'import { appendObservation } from "./log";', allowed: false },
  { file: "cli/step-progress/tell-state.ts", code: 'import { lendSnapshot } from "../record";', allowed: false },
  { file: "cli/step-progress/reviews.ts", code: 'import { unclaimedTells } from "./tell-state";', allowed: true },
  { file: "cli/hooks.ts", code: 'import { recipientTellState } from "./step-progress/tell-state";', allowed: false },
  { file: "cli/hooks.ts", code: 'import { passToReviewer } from "./step-progress/mid-turn";', allowed: false },
  { file: "cli/hooks.ts", code: 'import { logReviewObservations } from "./step-progress";', allowed: true },
  {
    file: `${SCRIPTS}/reviewer-session.ts`,
    code: 'import { nativeCodexArgs } from "./codex-review-policy";',
    allowed: true,
  },
  { file: `${SCRIPTS}/reviewer-session.ts`, code: 'import { observeHook } from "./native-review";', allowed: true },
  {
    file: `${SCRIPTS}/harness/rex.ts`,
    code: 'import { nativeCodexArgs } from "../codex-review-policy";',
    allowed: false,
  },
  {
    file: `${SCRIPTS}/harness/nested/probe.ts`,
    code: 'export { observeHook } from "../../native-review";',
    allowed: false,
  },
  { file: "cli/review.ts", code: 'import { stepHarness } from "./harness";', allowed: true },
  {
    file: "cli/review.ts",
    code: 'import type { Review } from "../plugin/skills/review-loop/scripts/contracts";',
    allowed: true,
  },
  {
    file: "cli/review.ts",
    code: 'import { reviewerSession } from "../plugin/skills/review-loop/scripts/reviewer-session";',
    allowed: false,
  },
  { file: "cli/supervised.ts", code: 'import { reviewDriver } from "./review";', allowed: true },
  {
    file: "cli/supervised.ts",
    code: 'import { driveRound } from "../plugin/skills/review-loop/scripts/drive-round";',
    allowed: false,
  },
  {
    file: "cli/hooks.ts",
    code: 'import { observeHook } from "../plugin/skills/review-loop/scripts/native-review";',
    allowed: false,
  },
  { file: "cli/step-progress/log.ts", code: 'import { openPane } from "../rex";', allowed: false },
  { file: "cli/step-progress/log.ts", code: 'import { recordHook } from "../hooks";', allowed: false },
  {
    file: "cli/step-progress/log.ts",
    code: 'import type { ReviewerObservation } from "../../plugin/skills/review-loop/scripts/contracts";',
    allowed: true,
  },
  {
    file: "cli/step-progress/log.ts",
    code: 'import { observeHook } from "../../plugin/skills/review-loop/scripts/native-review";',
    allowed: false,
  },
  {
    file: "cli/review.ts",
    code: 'import { runRound } from "../plugin/skills/review-loop/scripts/round-command";',
    allowed: true,
  },
  {
    file: "cli/review.ts",
    code: 'import { driveRound } from "../plugin/skills/review-loop/scripts/drive-round";',
    allowed: false,
  },
  { file: "cli/review.ts", code: 'import { stepReviews } from "./step-progress/reviews";', allowed: false },
  {
    file: "cli/run.ts",
    code: 'import { runRound } from "../plugin/skills/review-loop/scripts/round-command";',
    allowed: false,
  },
  {
    file: "cli/commands/step.ts",
    code: 'import type { RoundArgs } from "../../plugin/skills/review-loop/scripts/round-command";',
    allowed: false,
  },
  { file: "cli/future/nested.ts", code: 'import { taskSteps } from "../step-progress";', allowed: true },
  {
    file: "cli/future/nested.ts",
    code: 'import type { StoredProgress } from "../step-progress/stored";',
    allowed: false,
  },
  {
    file: "cli/commands/step.ts",
    code: 'export * from "../../plugin/skills/review-loop/scripts/lifecycle";',
    allowed: false,
  },
  {
    file: "cli/future/nested.ts",
    code: 'import { reviewLifecycle } from "../../plugin/skills/review-loop/scripts/lifecycle";',
    allowed: false,
  },
];

interface Diagnostic {
  category: string;
  location: { path: string; start: { line: number } };
}

test("biome.json keeps the review-loop runtime self-contained and its consumers on their entrances", () => {
  using tree = tempDir();
  const config = JSON.parse(readFileSync(join(root, "biome.json"), "utf8"));
  delete config.$schema;
  config.vcs = { enabled: false };
  writeFileSync(join(tree.path, "biome.json"), JSON.stringify(config));
  const files = Map.groupBy(cases, ({ file }) => file);
  for (const [file, lines] of files) {
    mkdirSync(dirname(join(tree.path, file)), { recursive: true });
    writeFileSync(join(tree.path, file), `${lines.map(({ code }) => code).join("\n")}\n`);
  }
  const lint = Bun.spawnSync(
    [join(root, "node_modules", ".bin", "biome"), "lint", "--only=style/noRestrictedImports", "--reporter=json", "."],
    { cwd: tree.path, stdout: "pipe", stderr: "pipe" },
  );
  const { diagnostics } = JSON.parse(lint.stdout.toString()) as { diagnostics: Diagnostic[] };
  const refused = new Set(
    diagnostics
      .filter(({ category }) => category === "lint/style/noRestrictedImports")
      .map(({ location }) => `${location.path}:${location.start.line}`),
  );
  const verdicts = cases.map((each) => {
    const line = files.get(each.file)!.indexOf(each) + 1;
    return { ...each, allowed: !refused.has(`${each.file}:${line}`) };
  });
  expect(verdicts).toEqual(cases);
});
