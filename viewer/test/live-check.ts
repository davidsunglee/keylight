#!/usr/bin/env bun
// Live-update check, in headless WebKit: a document page must show a change
// its stream never reports. Starts its own viewer over a scratch root, and
// exits 1 when a page stays stale.
//
//   bun viewer/test/live-check.ts [--mobile]

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, devices, type Page, webkit } from "playwright";
import { startViewer } from "../server";
import { freePort } from "./support";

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

const cases: [string, (page: Page) => Promise<string | null>][] = [
  ["a change made before the stream opens", changedBeforeTheStreamOpens],
  ["a change the stream never reports", changedUnreportedAfterTheStreamOpens],
];

async function failures(context: BrowserContext): Promise<number> {
  let failed = 0;
  for (const [name, check] of cases) {
    const page = await context.newPage();
    const problem = await check(page);
    await page.close();
    console.log(`${problem ? "✗" : "✓"} ${name}${problem ? `: ${problem}` : ""}`);
    if (problem) failed += 1;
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
