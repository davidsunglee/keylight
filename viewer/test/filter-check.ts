#!/usr/bin/env bun
// Task list check, in headless WebKit. The filter, on the task index in both
// arrangements and on a project page: a filter that matches no task must say so
// without pushing the page sideways, and the line must go once a task matches
// again or the filter is cleared. The index's arrangements: the choice survives
// a reload without a flash, and By project's groups fold, hold back all but
// their newest tasks, pin their headers below the topbar and follow the filter.
// Starts its own viewer over a scratch root, and exits 1 when a case fails.
//
//   bun viewer/test/filter-check.ts [--mobile]

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { startViewer } from "../server";
import { type BrowserCase, freePort, runCases } from "./support";

const mobile = process.argv.includes("--mobile");
const base = mkdtempSync(join(tmpdir(), "keylight-filter-check-"));
const root = join(base, "root");
const MANY = 12;
const LONG_PROJECT = "a-project-with-a-name-long-enough-to-wrap-on-a-phone";
const tasks = [
  ...Array.from({ length: MANY }, (_, i) => ["many", `m${i}`]),
  ["proj", "alpha"],
  ["proj", "beta"],
  [LONG_PROJECT, "solo"],
];
for (const [i, [project, task]] of tasks.entries()) {
  const file = join(root, project ?? "", task ?? "", `01-research-${task}.md`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `# ${task}\n`);
  const when = new Date(Date.now() - (i + 1) * 60_000);
  utimesSync(file, when, when);
}
const port = await freePort();
const viewer = startViewer({ root, port, publicUrl: null, configDir: join(base, "config") });
const index = `http://localhost:${port}/`;

interface Target {
  name: string;
  address: string;
  byProject?: boolean;
}

const targets: Target[] = [
  { name: "Recent", address: index },
  { name: "By project", address: index, byProject: true },
  { name: "project page", address: `http://localhost:${port}/view/proj` },
];

async function open(page: Page, target: Target): Promise<void> {
  await page.addInitScript((byProject) => {
    if (byProject) localStorage.setItem("keylight-arrangement", "projects");
    else localStorage.removeItem("keylight-arrangement");
  }, Boolean(target.byProject));
  await page.goto(target.address, { waitUntil: "load" });
}

async function typed(page: Page, target: Target, ...values: string[]): Promise<void> {
  await open(page, target);
  for (const value of values) await page.locator("#filter").fill(value);
}

async function noMatchLine(page: Page): Promise<string | null> {
  const line = page.locator("#no-match");
  return (await line.isVisible()) ? ((await line.textContent()) ?? "") : null;
}

async function shownCards(scope: Page | Locator): Promise<number> {
  return scope.locator(".task:visible").count();
}

async function sidewaysOverflow(page: Page): Promise<string | null> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  return overflow > 1 ? `the page overflows sideways by ${overflow}px` : null;
}

const group = (page: Page, project: string) =>
  page.locator(".project").filter({ has: page.locator(".project-name", { hasText: new RegExp(`^${project}$`) }) });

async function unmatchedFilterShowsNoMatch(page: Page, target: Target): Promise<string | null> {
  await typed(page, target, "zzz");
  const line = await noMatchLine(page);
  if (line === null) return "the line is hidden";
  return line === 'No tasks match "zzz"' ? null : `the line reads '${line}'`;
}

async function noMatchTakesTheFirstCardsPlace(page: Page, target: Target): Promise<string | null> {
  await typed(page, target);
  const first = await page.locator(".task:visible, .project:visible").first().boundingBox();
  await page.locator("#filter").fill("zzz");
  const line = await page.locator("#no-match").boundingBox();
  if (!first || !line) return "the first card or the line has no box";
  const offset = Math.round(line.y - first.y);
  return offset === 0 ? null : `the line sits ${offset}px below the first card's place`;
}

async function longUnmatchedFilterFits(page: Page, target: Target): Promise<string | null> {
  await typed(page, target, "z".repeat(80));
  if ((await noMatchLine(page)) === null) return "the line is hidden";
  return sidewaysOverflow(page);
}

async function matchingFilterHidesNoMatch(page: Page, target: Target): Promise<string | null> {
  await typed(page, target, "zzz", "alpha");
  if ((await noMatchLine(page)) !== null) return "the line is shown";
  const cards = await shownCards(page);
  return cards === 1 ? null : `${cards} cards are shown`;
}

async function clearedFilterHidesNoMatch(page: Page, target: Target): Promise<string | null> {
  await open(page, target);
  const before = await shownCards(page);
  await page.locator("#filter").fill("zzz");
  await page.locator("#filter").fill("");
  if ((await noMatchLine(page)) !== null) return "the line is shown";
  const cards = await shownCards(page);
  return cards === before ? null : `${cards} cards are shown, not the ${before} shown before filtering`;
}

async function openResearch(page: Page): Promise<void> {
  await page.locator(".task:visible a.chip").first().click();
  await page.waitForURL("**/*.md");
}

async function filterFollowsHistory(page: Page, target: Target): Promise<string | null> {
  const query = "proj ALPHA";
  await typed(page, target, "proj", query);
  const filter = page.locator("#filter");
  await openResearch(page);
  await page.goBack();
  if ((await filter.inputValue()) !== query) return "Back lost the filter";
  if ((await shownCards(page)) !== 1 || (await page.locator(".task:visible .task-name").textContent()) !== "alpha") {
    return "Back did not restore the matching task";
  }
  if (target.byProject && (await group(page, "proj").locator(".project-count").textContent()) !== "1 of 2 tasks") {
    return "Back did not restore the project count";
  }
  await openResearch(page);
  await page.goto(target.address);
  return (await filter.inputValue()) || (await shownCards(page)) < 2 ? "a fresh visit kept the filter" : null;
}

async function latestFilterSurvivesBack(page: Page): Promise<string | null> {
  await open(page, targets[0]!);
  const filter = page.locator("#filter");
  await filter.pressSequentially("x".repeat(110));
  await filter.fill("beta");
  await openResearch(page);
  await page.goBack();
  if ((await filter.inputValue()) !== "beta") return "Back restored an older query after rapid typing";
  await filter.clear();
  await openResearch(page);
  await page.goBack();
  return (await filter.inputValue()) || (await shownCards(page)) !== tasks.length ? "Back undid a clear" : null;
}

const filterCases: [string, (page: Page, target: Target) => Promise<string | null>][] = [
  ["a filter that matches nothing says so", unmatchedFilterShowsNoMatch],
  ["the line takes the first card's place", noMatchTakesTheFirstCardsPlace],
  ["a long unmatched filter stays on the page", longUnmatchedFilterFits],
  ["a matching filter hides the line", matchingFilterHidesNoMatch],
  ["clearing the filter hides the line", clearedFilterHidesNoMatch],
  ["Back restores the filter and a fresh visit starts unfiltered", filterFollowsHistory],
];

async function arrangementSurvivesReload(page: Page): Promise<string | null> {
  for (const [choice, shown, hidden] of [
    ["projects", "#projects", "#tasks"],
    ["recent", "#tasks", "#projects"],
  ] as const) {
    await page.goto(index, { waitUntil: "load" });
    await page.locator(`[data-arrangement-choice="${choice}"]`).click();
    // Without the page's script, only what runs before first paint can choose the arrangement.
    await page.route("**/assets/app.js", (route) => route.abort());
    await page.reload({ waitUntil: "load" });
    await page.unroute("**/assets/app.js");
    if (!(await page.locator(shown).isVisible()) || (await page.locator(hidden).isVisible())) {
      return `after choosing ${choice} and reloading, ${shown} is not the arrangement shown before the script runs`;
    }
  }
  return null;
}

async function toggleFitsBesideHeading(page: Page): Promise<string | null> {
  for (const target of targets.slice(0, 2)) {
    await open(page, target);
    const heading = await page.locator(".listing-head h1").boundingBox();
    const toggle = await page.locator(".arrangement").boundingBox();
    if (!heading || !toggle) return "the heading or the toggle has no box";
    if (toggle.y > heading.y + heading.height || toggle.x < heading.x + heading.width) {
      return `in ${target.name}, the toggle is not beside the heading`;
    }
    const overflow = await sidewaysOverflow(page);
    if (overflow) return `in ${target.name}, ${overflow}`;
  }
  return null;
}

async function unmatchedGroupsHide(page: Page): Promise<string | null> {
  await typed(page, targets[1]!, "alpha");
  const shown = await page.locator(".project:visible .project-name").allTextContents();
  return shown.join() === "proj" ? null : `the groups shown are ${shown.join(", ") || "none"}`;
}

async function foldedGroupCountsMatches(page: Page): Promise<string | null> {
  await open(page, targets[1]!);
  const proj = group(page, "proj");
  await proj.locator(".project-fold").click();
  await page.locator("#filter").fill("alpha");
  if (!(await proj.isVisible())) return "the folded group with a match is hidden";
  const count = await proj.locator(".project-count").textContent();
  if (count !== "1 of 2 tasks") return `its count reads '${count}'`;
  const cards = await shownCards(proj);
  if (cards) return `the folded group shows ${cards} cards`;
  await page.locator("#filter").fill("");
  const cleared = await proj.locator(".project-count").textContent();
  return cleared === "2 tasks" ? null : `with the filter cleared its count reads '${cleared}'`;
}

async function groupFoldsWhileFiltering(page: Page): Promise<string | null> {
  await typed(page, targets[1]!, "many");
  const many = group(page, "many");
  if ((await shownCards(many)) !== MANY) return "the filter does not show every match in the open group";
  await many.locator(".project-fold").click();
  if (await shownCards(many)) return "folding while filtering leaves cards shown";
  if ((await many.locator(".project-fold").getAttribute("aria-expanded")) !== "false") {
    return "the folded group's header is not marked collapsed";
  }
  await page.locator("#filter").fill("many m1");
  return (await shownCards(many)) ? "typing more opened the folded group" : null;
}

async function showAllRevealsTheRest(page: Page): Promise<string | null> {
  await open(page, targets[1]!);
  const many = group(page, "many");
  const showAll = many.locator(".show-all");
  if ((await shownCards(many)) !== 5) return `the group shows ${await shownCards(many)} cards before Show all`;
  if ((await showAll.textContent()) !== `Show all ${MANY}`) return `the button reads '${await showAll.textContent()}'`;
  if ((await shownCards(group(page, "proj"))) !== 2 || (await group(page, "proj").locator(".show-all").count())) {
    return "a group of two holds tasks back";
  }
  await showAll.click();
  if ((await shownCards(many)) !== MANY) return `Show all leaves ${await shownCards(many)} cards shown`;
  if (await showAll.isVisible()) return "Show all stays after it was clicked";
  await page.locator("#filter").fill("zzz");
  await page.locator("#filter").fill("");
  return (await shownCards(many)) === MANY ? null : "clearing the filter held back tasks again after Show all";
}

async function headersPinBelowTopbar(page: Page): Promise<string | null> {
  await open(page, targets[1]!);
  const many = group(page, "many");
  await many.locator(".show-all").click();
  const head = many.locator(".project-head");
  const natural = await head.boundingBox();
  if (!natural) return "the header has no box";
  await page.evaluate((y) => window.scrollTo(0, y), natural.y + 200);
  const pinned = await head.boundingBox();
  const topbar = await page.locator(".topbar").boundingBox();
  if (!pinned || !topbar) return "the header or the topbar has no box";
  const gap = Math.round(pinned.y - (topbar.y + topbar.height));
  return Math.abs(gap) <= 1 ? null : `the scrolled header sits ${gap}px from the topbar's bottom`;
}

const pageCases: BrowserCase[] = [
  ["Back keeps the latest filter after rapid edits and clearing", latestFilterSurvivesBack],
  ["the arrangement survives a reload without a flash", arrangementSurvivesReload],
  ["the toggle fits beside the heading", toggleFitsBesideHeading],
  ["groups with no match hide", unmatchedGroupsHide],
  ["a folded group counts its matches", foldedGroupCountsMatches],
  ["a group folds while filtering", groupFoldsWhileFiltering],
  ["Show all reveals the rest", showAllRevealsTheRest],
  ["group headers pin below the topbar", headersPinBelowTopbar],
];

const cases: BrowserCase[] = [
  ...targets.flatMap((target) =>
    filterCases.map(([name, check]): BrowserCase => [`${target.name}: ${name}`, (page) => check(page, target)]),
  ),
  ...pageCases,
];

try {
  process.exitCode = await runCases(mobile, cases);
} finally {
  await viewer.stop();
  rmSync(base, { recursive: true, force: true });
}
