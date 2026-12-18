// What a scripted reviewer answers and where its harness files a conversation,
// shared by the headless and native fakes.
import { join } from "node:path";

export interface ReviewAct {
  /** Answers with one should-fix finding, or none. */
  verdict?: "clean" | "findings";
  /** Answers with exactly these bytes instead. */
  findings?: string;
  exit?: number;
  stderr?: string;
  /** Answers only once the test writes cues/<name>. */
  awaitCue?: string;
  /** Native: takes its opening line, and fires its first hook, only once the test writes cues/<name>, as a harness at a startup dialog. */
  startCue?: string;
  /** Files no conversation, as a harness that lost it. */
  forget?: boolean;
  /** Reports this conversation instead of the one launched or resumed. */
  conversation?: string;
  /** Native: a sub-agent writes findings to the same path first, which must not count. */
  child?: string;
  /** Native: the findings file is overwritten with these bytes after the write its hook reported. */
  overwrite?: string;
  /** Native Claude Code: the turn ends with a sub-agent still running, and a later turn of the harness's finishes it. */
  background?: boolean;
  /** Native Codex: the turn is interrupted after the write, and no Stop follows. */
  interrupt?: boolean;
  /** Native: the reviewer writes nothing and its turn ends. */
  silent?: boolean;
}

export function answer(act: ReviewAct): string {
  if (act.findings !== undefined) return act.findings;
  const finding = {
    id: "S1",
    severity: "should-fix",
    file: "sample.txt",
    line: 1,
    sibling_sites: [],
    finding: "The bound is one short of the requirement.",
    requires_design_decision: false,
  };
  const findings = act.verdict === "clean" ? [] : [finding];
  return JSON.stringify({
    verdict: act.verdict ?? "findings",
    summary: `Standards: ${findings.length}. Spec: 0.`,
    standards: findings,
    spec: [],
  });
}

export function conversationFile(program: string, id: string) {
  return program === "codex"
    ? join(process.env.CODEX_HOME as string, "sessions", "2026", "12", "16", `rollout-2026-12-16T00-00-00-${id}.jsonl`)
    : join(process.env.CLAUDE_CONFIG_DIR as string, "projects", "-fake", `${id}.jsonl`);
}
