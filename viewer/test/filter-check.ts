#!/usr/bin/env bun
// Tasks filter check, in headless WebKit, on the task index and on a project
// page: a filter that matches no task must say so without pushing the page
// sideways, and the line must go once a task matches again or the filter is
// cleared. Starts its own viewer over a scratch root, and exits 1 when a case
// fails.
//
//   bun viewer/test/filter-check.ts [--mobile]

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, devices, type Page, webkit } from "playwright";
import { startViewer } from "../server";
import { freePort } from "./support";

const mobile = process.argv.includes("--mobile");
const base = mkdtempSync(join(tmpdir(), "keylight-filter-check-"));
const root = join(base, "root");
for (const task of ["alpha", "beta"]) {
  mkdirSync(join(root, "proj", task), { recursive: true });
  writeFileSync(join(root, "proj", task, `01-research-${task}.md`), `# ${task}\n`);
}
const port = await freePort();
const viewer = startViewer({ root, port, publicUrl: null, configDir: join(base, "config") });
const pages = [
  { name: "task index", address: `http://localhost:${port}/` },
  { name: "project page", address: `http://localhost:${port}/view/proj` },
];
async function typed(page: Page, address: string, ...values: string[]): Promise<void> {
  await page.goto(address, { waitUntil: "load" });
  for (const value of values) await page.locator("#filter").fill(value);
}

async function noMatchLine(page: Page): Promise<string | null> {
  const line = page.locator("#no-match");
  return (await line.isVisible()) ? ((await line.textContent()) ?? "") : null;
}

async function shownCards(page: Page): Promise<number> {
  return page.locator("#tasks .task:visible").count();
}

async function unmatchedFilterShowsNoMatch(page: Page, address: string): Promise<string | null> {
  await typed(page, address, "zzz");
  const line = await noMatchLine(page);
  if (line === null) return "the line is hidden";
  return line === 'No tasks match "zzz"' ? null : `the line reads '${line}'`;
}

async function noMatchTakesTheFirstCardsPlace(page: Page, address: string): Promise<string | null> {
  await typed(page, address);
  const card = await page.locator("#tasks .task").first().boundingBox();
  await page.locator("#filter").fill("zzz");
  const line = await page.locator("#no-match").boundingBox();
  if (!card || !line) return "the first card or the line has no box";
  const offset = Math.round(line.y - card.y);
  return offset === 0 ? null : `the line sits ${offset}px below the first card's place`;
}

async function longUnmatchedFilterFits(page: Page, address: string): Promise<string | null> {
  await typed(page, address, "z".repeat(80));
  if ((await noMatchLine(page)) === null) return "the line is hidden";
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  return overflow > 1 ? `the page overflows sideways by ${overflow}px` : null;
}

async function matchingFilterHidesNoMatch(page: Page, address: string): Promise<string | null> {
  await typed(page, address, "zzz", "alpha");
  if ((await noMatchLine(page)) !== null) return "the line is shown";
  const cards = await shownCards(page);
  return cards === 1 ? null : `${cards} cards are shown`;
}

async function clearedFilterHidesNoMatch(page: Page, address: string): Promise<string | null> {
  await typed(page, address, "zzz", "");
  if ((await noMatchLine(page)) !== null) return "the line is shown";
  const cards = await shownCards(page);
  return cards === 2 ? null : `${cards} cards are shown`;
}

const cases: [string, (page: Page, address: string) => Promise<string | null>][] = [
  ["a filter that matches nothing says so", unmatchedFilterShowsNoMatch],
  ["the line takes the first card's place", noMatchTakesTheFirstCardsPlace],
  ["a long unmatched filter stays on the page", longUnmatchedFilterFits],
  ["a matching filter hides the line", matchingFilterHidesNoMatch],
  ["clearing the filter hides the line", clearedFilterHidesNoMatch],
];

async function failures(context: BrowserContext): Promise<number> {
  let failed = 0;
  for (const target of pages) {
    for (const [name, check] of cases) {
      const page = await context.newPage();
      const problem = await check(page, target.address);
      await page.close();
      console.log(`${problem ? "✗" : "✓"} ${target.name}: ${name}${problem ? `: ${problem}` : ""}`);
      if (problem) failed += 1;
    }
  }
  return failed;
}

let failed = 1;
let browser: Browser | undefined;
try {
  browser = await webkit.launch();
  failed = await failures(
    await browser.newContext(mobile ? { ...devices["iPhone 15"] } : { viewport: { width: 1360, height: 900 } }),
  );
} finally {
  await browser?.close();
  await viewer.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
