#!/usr/bin/env bun
// Document navigation and live updates in headless WebKit, over a scratch root.
//
//   bun viewer/test/live-check.ts [--mobile]

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { startViewer } from "../server";
import { type BrowserCase, freePort, runCases } from "./support";

const mobile = process.argv.includes("--mobile");
const base = mkdtempSync(join(tmpdir(), "keylight-live-check-"));
const root = join(base, "root");
const file = join(root, "demo", "doc.md");
mkdirSync(join(root, "demo"), { recursive: true });
const port = await freePort();
const viewer = startViewer({ root, port, publicUrl: null, configDir: join(base, "config") });
const address = `http://localhost:${port}/view/demo/doc.md`;

/** Resolves with the page's own text once the document shows `text`, or with what it shows instead. */
async function shows(page: Page, text: string): Promise<string | null> {
  const doc = page.locator("#doc");
  try {
    await doc.getByText(text).waitFor({ timeout: 5000 });
    return null;
  } catch {
    return `the page still shows "${((await doc.textContent()) ?? "").trim()}"`;
  }
}

/** The change lands after the page is rendered and before its stream reaches the viewer. */
async function changedBeforeTheStreamOpens(page: Page): Promise<string | null> {
  writeFileSync(file, "first\n");
  await page.route("**/events?**", async (route) => {
    writeFileSync(file, "second\n");
    // macOS hands a new watch the changes of the moment before it started.
    await Bun.sleep(1000);
    await route.continue();
  });
  await page.goto(address, { waitUntil: "load" });
  return shows(page, "second");
}

/**
 * The stream opens once and reports nothing, and the change lands after the
 * refresh the page makes on opening it has read the document.
 */
async function changedUnreportedAfterTheStreamOpens(page: Page): Promise<string | null> {
  writeFileSync(file, "first\n");
  let streams = 0;
  await page.route("**/events?**", async (route) => {
    streams += 1;
    await route.fulfill({ status: 200, contentType: "text/event-stream", body: "retry: 600000\n\n" });
  });
  const changed = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/frag/**", async (route) => {
    reads += 1;
    if (reads > 1) {
      await changed.promise;
      return route.continue();
    }
    const stale = await route.fetch();
    writeFileSync(file, "second\n");
    changed.resolve();
    await route.fulfill({ response: stale });
  });
  await page.goto(address, { waitUntil: "load" });
  const problem = await shows(page, "second");
  if (problem) return problem;
  return streams === 1 ? null : `the stream was opened ${streams} times, so a reconnection may have shown the change`;
}

const paragraphs = "A paragraph in the document.\n\n".repeat(32);

async function openLive(page: Page, source: string) {
  writeFileSync(file, source);
  await page.goto(address);
  await page.waitForSelector("#live:visible");
}

async function readingPosition(page: Page): Promise<string | null> {
  const intro = `# Notes\n\n## Background\n\n${paragraphs}`;
  const section = `## Design\n\n### Details\n\n${paragraphs}`;
  await openLive(page, intro + section);
  const heading = page.locator("#doc #details");
  await heading.evaluate((el) => el.scrollIntoView());
  await page.evaluate(() => window.scrollBy(0, 120));
  const offset = () => heading.evaluate((el) => el.getBoundingClientRect().top);
  const before = await offset();

  for (const [i, extra] of [paragraphs, "", paragraphs].entries()) {
    const label = `Revision ${i}`;
    writeFileSync(file, `${intro}${label}\n\n${extra}${section}`);
    const problem = await shows(page, label);
    if (problem) return problem;
    const shift = (await offset()) - before;
    if (Math.abs(shift) > 1) return `the heading moved by ${shift}px after ${label}`;
  }

  const scroll = await page.evaluate(() => window.scrollY);
  writeFileSync(file, intro + section.replace("Details", "Revised") + paragraphs);
  await page.waitForSelector("#doc #revised");
  const drift = (await page.evaluate(() => window.scrollY)) - scroll;
  return Math.abs(drift) > 1 ? `losing the heading changed the scroll position by ${drift}px` : null;
}

async function lateDiagram(page: Page, move: boolean): Promise<string | null> {
  const intro = `## Background\n\n${paragraphs}`;
  const section = `## Reading\n\n${paragraphs}`;
  const draw = Promise.withResolvers<void>();
  await page.route("**/mermaid.esm.min.mjs", async (route) => {
    await draw.promise;
    await route.continue();
  });
  await openLive(page, intro + section);
  const heading = page.locator("#doc #reading");
  await heading.evaluate((el) => el.scrollIntoView());
  const before = await heading.evaluate((el) => el.getBoundingClientRect().top);
  writeFileSync(file, `${intro}\`\`\`mermaid\nflowchart TD\n A --> B --> C --> D\n\`\`\`\n\n${section}`);
  await page.waitForSelector('.mermaid-block[data-state="rendering"]', { timeout: 5000 });
  if (move) await page.evaluate(() => window.scrollTo(0, 0));
  draw.resolve();
  await page.waitForSelector('.mermaid-block[data-state="done"]', { timeout: 15000 });
  if (move) return (await page.evaluate(() => window.scrollY)) === 0 ? null : "pulled the reader back to the section";
  const shift = (await heading.evaluate((el) => el.getBoundingClientRect().top)) - before;
  return Math.abs(shift) > 1 ? `the heading moved by ${shift}px after rendering` : null;
}

async function foldedSection(page: Page): Promise<string | null> {
  const intro = `## Introduction\n\n${paragraphs}`;
  const section = `## Fold me\n\n### Hidden\n\n${paragraphs}## Last\n\n${paragraphs}`;
  await openLive(page, intro + section);
  await page.click("#doc #fold-me");
  await page.waitForSelector("#doc #hidden", { state: "hidden" });
  const heading = page.locator("#doc #last");
  await heading.evaluate((el) => el.scrollIntoView());
  const before = await heading.evaluate((el) => el.getBoundingClientRect().top);
  writeFileSync(file, `${intro}Earlier edit\n\n${section}`);
  const problem = await shows(page, "Earlier edit");
  if (problem) return problem;
  if (await page.isVisible("#doc #hidden")) return "the folded section reopened";
  const shift = (await heading.evaluate((el) => el.getBoundingClientRect().top)) - before;
  return Math.abs(shift) > 1 ? `the heading after the fold moved by ${shift}px` : null;
}

async function editsBelowReader(page: Page): Promise<string | null> {
  const intro = `## Current\n\n${paragraphs}`;
  const next = `## Next\n\n${paragraphs}`;
  await openLive(page, intro + next);
  await page.locator("#doc #next").evaluate((el) => el.scrollIntoView({ block: "center" }));
  const before = await page.evaluate(() => window.scrollY);
  writeFileSync(file, `${intro}More below\n\n${next}`);
  const problem = await shows(page, "More below");
  if (problem) return problem;
  const drift = (await page.evaluate(() => window.scrollY)) - before;
  return Math.abs(drift) > 1 ? `an edit below the reader scrolled the page by ${drift}px` : null;
}

async function copyWhileScrolled(page: Page): Promise<string | null> {
  const line = "abcdefghij".repeat(30);
  await openLive(page, `~~~ts\nconst value = "${line}";\n~~~\n\n~~~diff\n-old\n+${line}\n~~~\n`);
  const blocks = await page.locator("pre.code").all();
  if (blocks.length !== 2) return "expected a code block and a diff";
  for (const block of blocks) {
    const button = block.getByRole("button", { name: "Copy" });
    if (!mobile) await block.hover();
    const before = await button.boundingBox();
    if (!before) return "missing Copy button";
    const distance = await block.evaluate((pre) => {
      const code = pre.querySelector("code")!;
      const scroller = code.scrollWidth > code.clientWidth ? code : pre;
      scroller.scrollLeft = scroller.scrollWidth;
      return scroller.scrollLeft;
    });
    if (!distance) return "long code cannot scroll";
    const after = await button.boundingBox();
    if (!after || after.x !== before.x) return "the Copy button moved with the code";
    if (await button.evaluate((el) => getComputedStyle(el).opacity === "0")) return "the Copy button is invisible";
    if (mobile && (after.width < 44 || after.height < 44)) return "the Copy target is smaller than 44px";
  }
  return null;
}

const cases: BrowserCase[] = [
  ["Copy stays in place when code and diffs scroll sideways", copyWhileScrolled],
  ["a change made before the stream opens", changedBeforeTheStreamOpens],
  ["a change the stream never reports", changedUnreportedAfterTheStreamOpens],
  ["live edits keep the reader's offset into a section, with a fallback for a removed heading", readingPosition],
  ["the reader stays in place after a folded section", foldedSection],
  ["an edit before the next heading leaves the current section in place", editsBelowReader],
  ["a diagram rendering above the reader keeps the same heading in place", (page) => lateDiagram(page, false)],
  ["a late diagram respects the reader scrolling away", (page) => lateDiagram(page, true)],
  [
    "document navigation distinguishes repeated kinds inline and keeps parent folders reachable",
    async (page) => {
      const task = "project/binding-spec";
      const name = "02-research-existing-contracts.md";
      mkdirSync(join(root, task), { recursive: true });
      for (const entry of [name, "03-research-ownership-and-errors.md", "04-prd-binding.md"]) {
        writeFileSync(join(root, task, entry), "# Binding");
      }
      await page.goto(`http://localhost:${port}/view/${task}/${name}`);
      const here = await page.locator(".crumbs .here:visible").textContent();
      if (here !== (mobile ? "02 Research" : name)) return `unexpected location: ${here}`;
      if (mobile) await page.click("#sidebar-toggle");
      const project = page.locator('nav a[href="/view/project"]:visible');
      if ((await project.count()) !== 1) return "expected one visible project link";
      const labels = page.locator(".files .label");
      const expected = ["Research - existing contracts", "Research - ownership and errors", "PRD"];
      for (const [i, label] of expected.entries()) {
        const row = labels.nth(i);
        if ((await row.textContent()) !== label) return `expected ${label}`;
        if (await row.evaluate((el) => el.scrollWidth > el.clientWidth)) return `clipped label: ${label}`;
      }
      return null;
    },
  ],
];

if (!mobile) {
  cases.push([
    "wide content shares the reading column's left edge and can use more space",
    async (page) => {
      writeFileSync(file, "# Title\n\n## Section\n\nText\n\n| Name |\n| --- |\n| Item |\n\n```\ncode\n```\n");
      await page.setViewportSize({ width: 1920, height: 1000 });
      await page.goto(address);
      const prose = await page.locator("#doc p").boundingBox();
      if (!prose) return "missing paragraph";
      for (const selector of ["h1", "h2", ".table-wrap", "pre.code"]) {
        const box = await page.locator(`#doc ${selector}`).boundingBox();
        if (!box || box.x !== prose.x) return `${selector} does not align with the paragraph`;
        if (box.width <= prose.width && !selector.startsWith("h"))
          return `${selector} is confined to the reading column`;
      }
      return null;
    },
  ]);
  cases.push([
    "sidebar switches from drawer to persistent column",
    async (page) => {
      await page.setViewportSize({ width: 900, height: 800 });
      await page.goto(address);
      const toggle = page.locator("#sidebar-toggle");
      const expanded = () => toggle.getAttribute("aria-expanded");
      if ((await expanded()) !== "false") return "drawer starts open";
      await toggle.click();
      if ((await expanded()) !== "true") return "drawer did not open";
      await page.keyboard.press("Escape");
      if ((await expanded()) !== "false") return "Escape did not dismiss drawer";
      await page.setViewportSize({ width: 901, height: 800 });
      await page.waitForSelector('#sidebar-toggle[aria-expanded="true"]');
      await toggle.click();
      await page.reload();
      return (await expanded()) === "false" ? null : "collapsed column reopened";
    },
  ]);
}

try {
  process.exitCode = await runCases(mobile, cases);
} finally {
  await viewer.stop();
  rmSync(base, { recursive: true, force: true });
}
