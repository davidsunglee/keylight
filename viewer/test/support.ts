// Helpers shared by the viewer's tests and checks.

import { createServer } from "node:net";
import { devices, type Page, webkit } from "playwright";

/** A loopback port the operating system reports free right now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("the operating system assigned no port"));
      });
    });
  });
}

export function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  if (i !== -1) return argv[i + 1];
  const inline = argv.find((a) => a.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

export function viewportOptions(mobile: boolean) {
  return mobile ? devices["iPhone 15"]! : { viewport: { width: 1360, height: 900 } };
}

export type BrowserCase = [string, (page: Page) => Promise<string | null>];

export async function runCases(mobile: boolean, cases: BrowserCase[]) {
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext(viewportOptions(mobile));
    let failed = false;
    for (const [name, check] of cases) {
      const page = await context.newPage();
      const problem = await check(page);
      await page.close();
      console.log(`${problem ? "✗" : "✓"} ${name}${problem ? `: ${problem}` : ""}`);
      if (problem) failed = true;
    }
    return failed ? 1 : 0;
  } finally {
    await browser.close();
  }
}
