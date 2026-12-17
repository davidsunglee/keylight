// Checks a round's published findings against the result its review
// accepted, reading files only. Anything holding a review as evidence uses
// this, never the module that publishes.
import { readFileSync } from "node:fs";
import type { Review, StagedFindings } from "./contracts";
import { digest, readFindings } from "./findings-format";
import { reviewPaths } from "./review-paths";

export type PublishedFile = { path: string; state: "matches" | "missing" | "differs" };

/** Whether `path` holds exactly the accepted findings. */
export function matchesAccepted(path: string, accepted: StagedFindings): PublishedFile["state"] {
  let bytes: string;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    // Anything there that cannot be read as the file, such as a folder, is not the accepted findings.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "differs";
  }
  const read = readFindings(bytes);
  const same = digest(bytes) === accepted.sha256 && "findings" in read && read.findings.verdict === accepted.verdict;
  return same ? "matches" : "differs";
}

/** Where the accepted round of `review` publishes its findings, and whether they are there unchanged. */
export function publishedFindings(review: Review, accepted: StagedFindings): PublishedFile {
  const path = reviewPaths(review).round(accepted.round).findings;
  return { path, state: matchesAccepted(path, accepted) };
}

/** Whether `review` accepted a clean result for its current round, and its published findings are exactly those bytes. */
export function hasCleanFindings(review: Review): boolean {
  const { accepted } = review.current;
  return accepted?.verdict === "clean" && publishedFindings(review, accepted).state === "matches";
}
