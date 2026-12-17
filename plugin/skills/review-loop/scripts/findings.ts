// Stages a reviewer's answer where the reviewer cannot write, and publishes
// it once its round accepts it. Publication is a rename on one filesystem, so
// a reader sees no findings or the accepted bytes, never part of them.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Review, StagedFindings, Verdict } from "./contracts";
import { digest, readFindings } from "./findings-format";
import { reviewPaths } from "./review-paths";
import { matchesAccepted, publishedFindings } from "./verify-findings";

export type Publication = { published: string; verdict: Verdict } | { problem: string };

/** Validates `bytes` as the answer to the review's current request and keeps them for acceptance. */
export function stageFindings(review: Review, bytes: string): { staged: StagedFindings } | { problem: string } {
  const read = readFindings(bytes);
  if ("problem" in read) return read;
  const { reviewNumber, current } = review;
  const path = reviewPaths(review).staged(current.requestId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  const { round, requestId } = current;
  return { staged: { reviewNumber, round, requestId, verdict: read.findings.verdict, sha256: digest(bytes) } };
}

/** Publishes the accepted findings, or finds them already published, and returns where they are. */
export function publishFindings(review: Review, accepted: StagedFindings): Publication {
  const { round } = accepted;
  const published = publishedFindings(review, accepted);
  if (published.state === "matches") return { published: published.path, verdict: accepted.verdict };
  const mismatch = `does not hold the findings accepted for round ${round} (sha256 ${accepted.sha256}). It is left for inspection.`;
  if (published.state === "differs") return { problem: `${published.path} ${mismatch}` };
  const staged = reviewPaths(review).staged(accepted.requestId);
  const state = matchesAccepted(staged, accepted);
  if (state === "differs") return { problem: `${staged} ${mismatch}` };
  if (state === "missing")
    return { problem: `The findings accepted for round ${round} are in neither ${staged} nor ${published.path}.` };
  mkdirSync(dirname(published.path), { recursive: true });
  try {
    renameSync(staged, published.path);
  } catch (error) {
    // Another caller published them first.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return publishFindings(review, accepted);
  }
  return { published: published.path, verdict: accepted.verdict };
}
