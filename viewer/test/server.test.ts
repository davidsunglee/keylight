// The viewer over real loopback HTTP: one server on a spare port, over a
// temporary artifact root with a directory outside it that nothing may reach.

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EMBED_SANDBOX, escapeHtml } from "../render";
import { startViewer, type Viewer, type ViewerOptions } from "../server";
import { loadThemes, themeCss } from "../themes";
import { freePort } from "./support";

const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: https:; font-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'";
const PUBLIC_URL = "https://box.example.ts.net";
const OPAQUE = "3f2a9c1e-1b2c-4d5e-8f90-123456789abc";
const MINUTE = 60_000;
const ARCHIVED_MTIME = new Date(2025, 2, 4, 12);
const { version: mermaidVersion } = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "..", "node_modules", "mermaid", "package.json"), "utf8"),
);
const MERMAID = `/assets/mermaid/${mermaidVersion}`;
const MERMAID_MODULE = `data-mermaid="${MERMAID}/mermaid.esm.min.mjs"`;

const base = realpathSync(mkdtempSync(join(tmpdir(), "keylight-viewer-")));
const root = join(base, "artifacts");
const configDir = join(base, "config");
const outside = join(base, "outside");

const RESEARCH = `---
type: research
---
# Research gates

Stream<T> stays text, and <b onclick="x()">bold</b> stays bold.

## Findings

### Speed

## Open questions
`;

/** Writes `files` under the root, each modified `age` ago. */
function plant(age: number, files: Record<string, string>) {
  plantAt(new Date(Date.now() - age), files);
}

function plantAt(when: Date, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
    utimesSync(abs, when, when);
  }
}

function buildFixture() {
  mkdirSync(join(configDir, "themes"), { recursive: true });
  writeFileSync(
    join(configDir, "themes", "dim"),
    "background = #1a1a1a\nforeground = #e0e0e0\n" +
      ["#000", "#600000", "#006000", "#606000", "#000080", "#600060", "#006060"]
        .map((color, i) => `palette = ${i}=${color}`)
        .join("\n"),
  );
  mkdirSync(join(root, "keylight", OPAQUE, "00-prd-misleading.md"), { recursive: true });
  mkdirSync(join(outside, "dir"), { recursive: true });
  writeFileSync(join(outside, "secret.md"), "# Secret");
  writeFileSync(join(outside, "dir", "secret.txt"), "secret");
  writeFileSync(join(outside, "dir", "notes.md"), "# Outside notes");
  plant(0, {
    "keylight/add-gates/01-research-gates.md": RESEARCH,
    "keylight/add-gates/02-tdd-gates.md": "# TDD gates\n\n### Early\n\n## Design\n\n### Shape\n",
    "keylight/add-gates/page.html": "<p>artifact</p>",
    "keylight/add-gates/page.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"></html>',
    "keylight/add-gates/chart.svg": "<svg></svg>",
    "keylight/add-gates/pic.png": "png",
    "keylight/add-gates/notes.txt": "not listed",
    "keylight/add-gates/.draft.md": "hidden",
    "keylight/add-gates/task.md": "# Add gates\n",
    "keylight/add-gates/pr-description.md": "# PR\n",
    "keylight/add-gates/reviews/01-review-prompt-phase-1.md": "# Review prompt\n",
    "keylight/empty/readme.txt": "no documents",
  });
  plant(10 * MINUTE, { "loose/notes.md": "# No project\n", "deep/nested/task/notes.md": "# Too deep\n" });
  plant(2 * 60 * MINUTE, {
    [`keylight/${OPAQUE}/01-decisions-cache-layer.md`]: "# Cache layer\n",
    [`keylight/${OPAQUE}/02-review-prompt-cache-layer.md`]: "# Review\n",
  });
  plant(3 * 24 * 60 * MINUTE, { "keylight/older/01-prd-older.md": "# Older\n" });
  plantAt(ARCHIVED_MTIME, { "archive/2025/pr-description.md": "# Old PR\n" });
  plant(0, { "node_modules/pkg/README.md": "# Dependency\n", "top.md": "# At the root\n" });
  symlinkSync(join(outside, "dir"), join(root, "keylight", "escape"));
  symlinkSync(join(outside, "dir", "secret.txt"), join(root, "keylight", "add-gates", "secret.txt"));
  symlinkSync(join(outside, "secret.md"), join(root, "keylight", "add-gates", "secret.md"));
  symlinkSync(join(base, "nowhere"), join(root, "keylight", "add-gates", "broken.md"));
  symlinkSync("loop.md", join(root, "keylight", "add-gates", "loop.md"));
}

let port = 0;
let viewer: Viewer;
const optionsFor = (overrides: Partial<ViewerOptions> = {}): ViewerOptions => ({
  root,
  port,
  publicUrl: PUBLIC_URL,
  configDir,
  ...overrides,
});

beforeAll(async () => {
  buildFixture();
  port = await freePort();
  viewer = startViewer(optionsFor());
});

afterAll(async () => {
  await viewer?.stop();
  rmSync(base, { recursive: true, force: true });
});

const get = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", ...init });

const text = async (path: string) => {
  const res = await get(path);
  expect(res.status).toBe(200);
  return res.text();
};

const headersOf = (res: Response) => Object.fromEntries(res.headers.entries());

/** The Recent arrangement of an index page. */
const recentOf = (body: string) =>
  body.split('<ul class="tasks" id="tasks">')[1]?.split('<div class="projects"')[0] ?? "";

/** The By project arrangement of an index page, one entry per group. */
const groupsOf = (body: string) =>
  (body.split('<div class="projects" id="projects">')[1]?.split('<p class="no-match"')[0] ?? "")
    .split('<section class="project">')
    .slice(1);

const taskNames = (html: string) =>
  [...html.matchAll(/<a class="task-name" href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);

/** Reads an event stream until `pattern` arrives, or fails after five seconds. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, pattern: string): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  const deadline = Date.now() + 5000;
  while (!seen.includes(pattern)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`no ${JSON.stringify(pattern)} in the event stream, only ${JSON.stringify(seen)}`);
    const timeout = Bun.sleep(left).then(() => ({ done: true, value: undefined }) as const);
    const chunk = await Promise.race([reader.read(), timeout]);
    if (chunk.done) throw new Error(`the event stream ended before ${JSON.stringify(pattern)}`);
    seen += decoder.decode(chunk.value);
  }
  return seen;
}

/** An open event stream, closed by the client when disposed. */
async function openEvents(
  path: string,
): Promise<AsyncDisposable & { res: Response; until(pattern: string): Promise<string> }> {
  const abort = new AbortController();
  const res = await get(path, { signal: abort.signal });
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  if (!reader) throw new Error("the event stream has no body");
  return {
    res,
    until: (pattern) => readUntil(reader, pattern),
    [Symbol.asyncDispose]: async () => {
      abort.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

/**
 * What the stream shows up to `pattern`, after making `change` as often as it takes.
 * A change made in the first moments of a watch is sometimes never reported, and the next one is.
 */
async function reportedAfter(
  events: { until(pattern: string): Promise<string> },
  pattern: string,
  change: () => void,
): Promise<string> {
  const report = events.until(pattern);
  let settled = false;
  const settle = () => {
    settled = true;
  };
  report.then(settle, settle);
  while (!settled) {
    change();
    await Promise.race([report.catch(settle), Bun.sleep(250)]);
  }
  return report;
}

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((address) => address && address.family === "IPv4" && !address.internal)?.address;

function refuses(host: string, at: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port: at });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
  });
}

describe("the viewer's guards", () => {
  test("listens on loopback only", async () => {
    expect(await refuses("127.0.0.1", port)).toBe(false);
    if (lanAddress) expect(await refuses(lanAddress, port)).toBe(true);
  });

  test("answers only the loopback names and the public URL's host, refusing any other with 421", async () => {
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "box.example.ts.net"]) {
      expect((await get("/__ping", { headers: { host } })).status).toBe(200);
    }
    const rebound = await get("/__ping", { headers: { host: `attacker.example:${port}` } });
    expect(rebound.status).toBe(421);
    expect(await rebound.text()).toBe("Unknown host");
  });

  test("refuses any method but GET and HEAD with 405, after the Host check", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await get("/raw/keylight/add-gates/page.html", { method });
      expect(res.status).toBe(405);
      expect(await res.text()).toBe("Method not allowed");
    }
    expect((await get("/", { method: "POST", headers: { host: "attacker.example" } })).status).toBe(421);
    const head = await get("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("the index", () => {
  test("lists every task, in a project or directly under the root, newest first", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(headersOf(res)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PAGE_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    const body = await res.text();
    expect(taskNames(recentOf(body))).toEqual([
      ["/view/keylight/add-gates", "add-gates"],
      ["/view/loose", "loose"],
      [`/view/keylight/${OPAQUE}`, "cache-layer"],
      ["/view/keylight/older", "older"],
      ["/view/archive/2025", "2025"],
    ]);
    expect(body).toContain('placeholder="Filter 5 tasks"');
    expect(body).toContain('</section></div><p class="no-match" id="no-match" aria-live="polite"></p></div>');
  });

  test("offers Recent and By project beside the heading, Recent pressed until the script reads the device's choice", async () => {
    const body = await text("/");
    expect(body).toContain(
      '<div class="listing arrangeable"><div class="listing-head"><h1>Tasks</h1>' +
        '<div class="arrangement" role="group" aria-label="Arrange tasks">' +
        '<button type="button" data-arrangement-choice="recent" aria-pressed="true">Recent</button>' +
        '<button type="button" data-arrangement-choice="projects" aria-pressed="false">By project</button></div></div>',
    );
  });

  test("groups the tasks by project, projects by their newest task, with no project last", async () => {
    const groups = groupsOf(await text("/"));
    const heads = groups.map((group) => {
      const [, name, count, age] =
        group.match(
          /<span class="project-name">([^<]+)<\/span><span class="project-meta"><span class="project-count">([^<]+)<\/span> &middot; <time [^>]+>([^<]+)<\/time>/,
        ) ?? [];
      return [name, count, age, group.match(/<a class="project-open" href="([^"]+)"/)?.[1] ?? ""];
    });
    expect(heads).toEqual([
      ["keylight", "3 tasks", "just now", "/view/keylight"],
      ["archive", "1 task", "Mar 4, 2025", "/view/archive"],
      ["No project", "1 task", "10m ago", ""],
    ]);
    expect(groups.map(taskNames)).toEqual([
      [
        ["/view/keylight/add-gates", "add-gates"],
        [`/view/keylight/${OPAQUE}`, "cache-layer"],
        ["/view/keylight/older", "older"],
      ],
      [["/view/archive/2025", "2025"]],
      [["/view/loose", "loose"]],
    ]);
    expect(groups[0]).toStartWith(
      '<div class="project-head"><button type="button" class="project-fold" aria-expanded="true">' +
        '<span class="fold-mark" aria-hidden="true"></span><span class="project-name">keylight</span>',
    );
    expect(groups[0]).toContain(
      '<a class="project-open" href="/view/keylight" aria-label="Open keylight" title="Open keylight">&rarr;</a>' +
        '</div><ul class="tasks project-tasks"><li class="task" data-search="add-gates keylight keylight/add-gates">',
    );
    for (const group of groups) {
      expect(group).not.toContain("task-project");
      expect(group).not.toContain("show-all");
      expect(group).not.toContain("beyond");
    }
  });

  test("a group of 7 tasks or more shows its 5 newest, then Show all; a group of 6 shows every task", async () => {
    const many = join(base, "many-root");
    for (const [project, count] of [
      ["seven", 7],
      ["six", 6],
    ] as const) {
      for (let i = 0; i < count; i++) {
        const file = join(many, project, `t${i}`, `01-prd-t${i}.md`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "# Task\n");
        const when = new Date(Date.now() - (project === "seven" ? i : 100 + i) * MINUTE);
        utimesSync(file, when, when);
      }
    }
    const at = await freePort();
    const other = startViewer({ root: many, port: at, publicUrl: null, configDir: join(base, "no-config") });
    try {
      const [seven, six] = groupsOf(await (await fetch(`http://127.0.0.1:${at}/`)).text());
      const held = (group = "") => [...group.matchAll(/<li class="task( beyond)?"/g)].map((m) => Boolean(m[1]));
      expect(held(seven)).toEqual([false, false, false, false, false, true, true]);
      expect(seven).toEndWith('</ul><button type="button" class="show-all">Show all 7</button></section>');
      expect(held(six)).toEqual([false, false, false, false, false, false]);
      expect(six).not.toContain("show-all");
    } finally {
      await other.stop();
    }
  });

  test("shows each task's project and age, and a chip per main document kind with a count of other files", async () => {
    const cards = recentOf(await text("/"))
      .split('<li class="task"')
      .slice(1);
    const projectsAndAges = cards.map((card) => {
      const [, href = "", project = "", age] =
        card.match(
          /<span class="when">(?:<a class="task-project" href="([^"]+)">([^<]+)<\/a> &middot; )?<time [^>]+>([^<]+)<\/time><\/span>/,
        ) ?? [];
      return [href, project, age];
    });
    expect(projectsAndAges).toEqual([
      ["/view/keylight", "keylight", "just now"],
      ["", "", "10m ago"],
      ["/view/keylight", "keylight", "2h ago"],
      ["/view/keylight", "keylight", "3d ago"],
      ["/view/archive", "archive", "Mar 4, 2025"],
    ]);
    expect(cards[0]).toStartWith(
      ' data-search="add-gates keylight keylight/add-gates"><div class="task-head">' +
        '<a class="task-name" href="/view/keylight/add-gates">add-gates</a>' +
        '<span class="when">',
    );
    expect(cards[0]).toContain(
      '</span></div><div class="chips">' +
        '<a class="chip" href="/view/keylight/add-gates/01-research-gates.md">Research</a>' +
        '<a class="chip" href="/view/keylight/add-gates/02-tdd-gates.md">TDD</a>' +
        '<a class="chip" href="/view/keylight/add-gates/pr-description.md">PR</a>' +
        '<a class="chip more" href="/view/keylight/add-gates">+4</a></div></li>',
    );
    expect(cards[2]).toContain(`href="/view/keylight/${OPAQUE}/01-decisions-cache-layer.md">Decisions</a>`);
    expect(cards[2]).not.toContain("review-prompt");
    expect(cards[2]).toContain(`<a class="chip more" href="/view/keylight/${OPAQUE}">+1</a>`);
    expect(cards[4]).toContain('href="/view/archive/2025/pr-description.md">PR</a>');
  });

  test("shows the archived file's exact modification time on its task card and directory row", async () => {
    const archivedTime = /<time datetime="([^"]+)" title="([^"]+)">Mar 4, 2025<\/time>/;
    const index = await text("/");
    const listing = await text("/view/archive/2025");
    const taskCard = index.split('<li class="task"').find((card) => card.includes('href="/view/archive/2025">2025'));
    const fileRow = listing.split("<li>").find((row) => row.includes('href="/view/archive/2025/pr-description.md"'));
    const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
      .formatToParts(ARCHIVED_MTIME)
      .find((part) => part.type === "timeZoneName")?.value;

    for (const html of [taskCard, fileRow]) {
      const [, datetime, title] = html?.match(archivedTime) ?? [];
      expect(datetime).toBe(ARCHIVED_MTIME.toISOString());
      expect(title).toMatch(/^Mar 4, 2025(?:,| at) 12:00:00\sPM /);
      expect(title?.split("PM ")[1]).toBe(zone);
    }
  });

  test("offers the configured themes, grouped by kind, with Auto first", async () => {
    const body = await text("/");
    expect(body).toContain('<button type="button" class="theme-button" id="theme-button" popovertarget="theme-menu"');
    expect(body).toContain('data-theme-choice=""><span class="swatch auto"></span><span class="name">Auto</span>');
    expect(body).toContain(
      '<div class="theme-group">Dark</div><button type="button" class="theme-choice" role="menuitemradio" ' +
        'aria-checked="false" data-theme-choice="dim"><span class="swatch" style="background:#1a1a1a;color:#7d7db6"></span>' +
        '<span class="name">Dim</span></button>',
    );
    expect(body).not.toContain('theme-group">Light');
  });
});

describe("the viewer's own routes", () => {
  test("/__ping names the app and its root", async () => {
    const res = await get("/__ping");
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "application/json;charset=utf-8"]);
    expect(await res.json()).toEqual({ app: "keylight-viewer", root, pid: expect.any(Number) });
  });

  test("/assets/theme.css is generated from the config directory's themes", async () => {
    const res = await get("/assets/theme.css");
    expect(res.status).toBe(200);
    expect(headersOf(res)).toMatchObject({ "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    expect(await res.text()).toBe(themeCss(loadThemes(configDir)));
  });

  test("/assets/ serves the viewer's files and the installed Mermaid's under its version, and nothing beside them", async () => {
    const app = await get("/assets/app.css");
    expect(app.status).toBe(200);
    expect(headersOf(app)).toMatchObject({ "content-type": "text/css;charset=utf-8", "cache-control": "no-cache" });
    expect(await app.text()).toBe(readFileSync(join(import.meta.dir, "..", "public", "app.css"), "utf8"));
    const script = await get("/assets/app.js");
    expect(script.status).toBe(200);
    expect(headersOf(script)).toMatchObject({
      "content-type": "text/javascript;charset=utf-8",
      "cache-control": "no-cache",
    });
    await script.arrayBuffer();
    const mermaid = await get(`${MERMAID}/mermaid.esm.min.mjs`);
    expect(mermaid.status).toBe(200);
    expect(headersOf(mermaid)).toMatchObject({
      "content-type": "text/javascript;charset=utf-8",
      "cache-control": "public, max-age=604800",
    });
    await mermaid.arrayBuffer();
    for (const path of [
      "/assets/nope.js",
      "/assets/",
      "/assets/..%2Fserver.ts",
      "/assets/mermaid/..%2F..%2Fpackage.json",
      "/assets/mermaid/mermaid.esm.min.mjs",
      "/assets/mermaid/11.0.0/mermaid.esm.min.mjs",
      `${MERMAID}`,
      `${MERMAID}/..%2Fpackage.json`,
    ]) {
      const res = await get(path);
      expect([path, res.status, await res.text()]).toEqual([path, 404, "Not found"]);
    }
    const bad = await get("/assets/%E0%A4");
    expect([bad.status, await bad.text()]).toEqual([400, "Bad path"]);
  });

  test("an unknown path is a 404 page", async () => {
    const res = await get("/elsewhere");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-security-policy")).toBe(PAGE_CSP);
    expect(await res.text()).toContain("<p><code>/elsewhere</code> is not under the artifact root.</p>");
  });
});

describe("documents and directories", () => {
  const doc = "keylight/add-gates/01-research-gates.md";

  test("/view/ renders a document with its files, outline and location", async () => {
    const body = await text(`/view/${doc}`);
    expect(body).toContain("<title>Research gates</title>");
    expect(body).toContain(`<body class="with-sidebar" ${MERMAID_MODULE} data-doc="${doc}">`);
    expect(body).toContain(
      '<span class="full-path"><a href="/" class="home">Artifacts</a><span class="sep">/</span>' +
        '<a href="/view/keylight">keylight</a><span class="sep">/</span><a href="/view/keylight/add-gates">add-gates</a>' +
        '<span class="sep">/</span><span class="here">01-research-gates.md</span></span>',
    );
    expect(body).toContain(
      '<span class="short-path"><a href="/view/keylight/add-gates">add-gates</a>' +
        '<span class="sep">/</span><span class="here">01 Research</span></span>',
    );
    expect(body).toContain(
      '<ul class="files">' +
        `<li><a href="/view/${doc}" class="active" aria-current="page" title="01-research-gates.md">` +
        '<span class="num">01</span><span class="label">Research</span></a></li>' +
        '<li><a href="/view/keylight/add-gates/02-tdd-gates.md" title="02-tdd-gates.md">' +
        '<span class="num">02</span><span class="label">TDD</span></a></li>' +
        '<li><a href="/view/keylight/add-gates/reviews" title="reviews">' +
        '<span class="num"></span><span class="label">Reviews</span></a></li>' +
        '<li><a href="/view/keylight/add-gates/pr-description.md" title="pr-description.md">' +
        '<span class="num"></span><span class="label">PR</span></a></li>' +
        '<li><a href="/raw/keylight/add-gates/chart.svg" target="_blank" rel="noopener" title="chart.svg">' +
        '<span class="num"></span><span class="label">chart.svg</span><span class="tag">image</span></a></li>' +
        '<li><a href="/raw/keylight/add-gates/page.html" target="_blank" rel="noopener" title="page.html">' +
        '<span class="num"></span><span class="label">page.html</span><span class="tag">html</span></a></li>' +
        '<li><a href="/raw/keylight/add-gates/pic.png" target="_blank" rel="noopener" title="pic.png">' +
        '<span class="num"></span><span class="label">pic.png</span><span class="tag">image</span></a></li>' +
        '<li><a href="/view/keylight/add-gates/task.md" title="task.md">' +
        '<span class="num"></span><span class="label">task</span></a></li></ul>',
    );
    expect(body).toContain(
      '<ul class="outline"><li class="l2"><details open><summary><span class="fold-mark" aria-hidden="true"></span>' +
        '<a href="#findings">Findings</a></summary><ul><li class="l3"><a href="#speed">Speed</a></li></ul></details></li>' +
        '<li class="l2"><a href="#open-questions">Open questions</a></li></ul>',
    );
    expect(body).toContain("<p>Stream&lt;T&gt; stays text, and <b>bold</b> stays bold.</p>");
  });

  test("/view/ names a directory called by an ID after its first numbered document", async () => {
    const body = await text(`/view/keylight/${OPAQUE}/01-decisions-cache-layer.md`);
    expect(body).toContain(`<a href="/view/keylight/${OPAQUE}">cache-layer</a>`);
    expect(await text(`/view/keylight/${OPAQUE}`)).toContain("<h1>cache-layer</h1>");
  });

  test("/view/ of a project lists its tasks newest first, with the filter, and nothing else it holds", async () => {
    const body = await text("/view/keylight/");
    expect(body).toContain("<title>keylight</title>");
    expect(body).toContain(`<body class="no-sidebar" ${MERMAID_MODULE}>`);
    expect(body).toContain(
      '<nav class="crumbs" aria-label="Location"><a href="/" class="home">Artifacts</a><span class="sep">/</span>' +
        '<span class="here">keylight</span></nav>',
    );
    expect(body).toContain(
      '<div class="listing"><div class="listing-head"><h1>keylight</h1></div>' +
        '<input id="filter" class="filter" type="search" placeholder="Filter 3 tasks" autocomplete="off">',
    );
    expect(taskNames(body)).toEqual([
      ["/view/keylight/add-gates", "add-gates"],
      [`/view/keylight/${OPAQUE}`, "cache-layer"],
      ["/view/keylight/older", "older"],
    ]);
    expect(body).not.toContain("&middot;");
    expect(body).not.toContain("arrangement");
    expect(body).not.toContain('id="projects"');
    expect(body).toContain('data-search="add-gates keylight keylight/add-gates"');
    expect(body).toContain('</ul><p class="no-match" id="no-match" aria-live="polite"></p></div>');
    expect(await text("/view/keylight")).toBe(body);
  });

  test("/view/ of a project with no tasks says so", async () => {
    const body = await text("/view/deep");
    expect(body).toContain('<h1>deep</h1></div><input id="filter"');
    expect(body).toContain('<ul class="tasks" id="tasks"><li>No tasks in this project.</li></ul></div>');
    expect(body).not.toContain('id="no-match"');
  });

  test("/view/ lists any other directory, with or without a trailing slash, and nothing a symlink takes outside the root", async () => {
    const body = await text("/view/keylight/add-gates/");
    expect(body).toContain(`<body class="no-sidebar" ${MERMAID_MODULE}>`);
    expect(body).toContain('<h1>add-gates</h1><ul class="rows">');
    const rows = [...body.matchAll(/<li><a href="([^"]+)"><span class="label">([^<]+)<\/span>/g)].map((m) => m[2]);
    expect(rows).toEqual([
      "01-research-gates.md",
      "02-tdd-gates.md",
      "chart.svg",
      "page.html",
      "pic.png",
      "pr-description.md",
      "reviews/",
      "task.md",
    ]);
    expect(await text("/view/keylight/add-gates")).toBe(body);
    for (const dir of ["", "loose", "keylight/add-gates/reviews", "deep/nested"]) {
      const listing = await text(`/view/${dir}`);
      expect([dir, listing.includes('<ul class="rows">'), listing.includes('id="filter"')]).toEqual([dir, true, false]);
    }
    expect(await text("/view/keylight/empty")).toContain('<ul class="rows"><li>No documents here.</li></ul>');
  });

  test("/view/ of a file that is not a document redirects to /raw/", async () => {
    const res = await get("/view/keylight/add-gates/page.html");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/raw/keylight/add-gates/page.html");
  });

  test("the live version follows rendered content, even when file size and modification time are unchanged", async () => {
    const version = async () => {
      const response = await get("/frag/top.md");
      return ((await response.json()) as { version: string }).version;
    };
    const original = await version();
    plantAt(ARCHIVED_MTIME, { "top.md": "# At the root\n" });
    expect(await version()).toBe(original);
    plantAt(ARCHIVED_MTIME, { "top.md": "# At the edge\n" });
    expect(await version()).not.toBe(original);
  });

  test("/frag/ returns a document's parts for a live refresh, and refuses anything else", async () => {
    const res = await get(`/frag/${doc}`);
    expect(res.status).toBe(200);
    expect(headersOf(res)).toMatchObject({
      "content-type": "application/json;charset=utf-8",
      "cache-control": "no-store",
    });
    const frag = (await res.json()) as Record<string, string>;
    const page = await text(`/view/${doc}`);
    expect(Object.keys(frag)).toEqual(["title", "html", "files", "outline", "version"]);
    expect(frag.title).toBe("Research gates");
    expect(page).toContain(`<article class="doc" id="doc" data-version="${frag.version}">`);
    for (const part of [frag.html, frag.files, frag.outline]) expect(page).toContain(part ?? "missing");
    const earlyRes = await get("/frag/keylight/add-gates/02-tdd-gates.md");
    expect(earlyRes.status).toBe(200);
    const early = (await earlyRes.json()) as Record<string, string>;
    expect(early.outline).toBe(
      '<ul class="outline"><li class="l3"><a href="#early">Early</a></li><li class="l2"><details open><summary>' +
        '<span class="fold-mark" aria-hidden="true"></span><a href="#design">Design</a></summary>' +
        '<ul><li class="l3"><a href="#shape">Shape</a></li></ul></details></li></ul>',
    );
    for (const path of ["/frag/keylight/add-gates", "/frag/keylight/add-gates/page.html"]) {
      const refused = await get(path);
      expect([refused.status, await refused.text()]).toEqual([400, "Not a document"]);
    }
  });

  test("/raw/ serves a file as it is, and sends a directory to /view/", async () => {
    const res = await get("/raw/keylight/add-gates/pic.png");
    expect(res.status).toBe(200);
    expect(headersOf(res)).toMatchObject({
      "content-type": "image/png",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(await res.text()).toBe("png");
    expect(await text(`/raw/${doc}`)).toBe(RESEARCH);
    const dir = await get("/raw/keylight/add-gates/");
    expect(dir.status).toBe(302);
    expect(dir.headers.get("location")).toBe("/view/keylight/add-gates");
  });

  test("/raw/ sandboxes HTML, XHTML and SVG artifacts in their own tab, as the embed frame does", async () => {
    for (const [name, type] of [
      ["page.html", "text/html;charset=utf-8"],
      ["page.xhtml", "application/xhtml+xml"],
      ["chart.svg", "image/svg+xml"],
    ]) {
      const res = await get(`/raw/keylight/add-gates/${name}`);
      expect([name, res.status, res.headers.get("content-type")]).toEqual([name, 200, type]);
      expect(res.headers.get("content-security-policy")).toBe(`sandbox ${EMBED_SANDBOX}`);
      await res.text();
    }
  });

  test("a document removed after it was found is a 404, as one never there", async () => {
    const gone = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    const read = spyOn(Bun, "file").mockImplementationOnce(() => {
      throw gone;
    });
    try {
      const res = await get("/view/keylight/older/01-prd-older.md");
      expect(res.status).toBe(404);
      expect(await res.text()).toContain(
        "<code>/view/keylight/older/01-prd-older.md</code> is not under the artifact root.",
      );
    } finally {
      read.mockRestore();
    }
  });

  test("a handler's failure is a 500, logged on the server", async () => {
    if (process.getuid?.() === 0) return;
    const unreadable = join(root, "keylight", "older", "01-prd-older.md");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    chmodSync(unreadable, 0o000);
    try {
      const res = await get("/view/keylight/older/01-prd-older.md");
      expect([res.status, await res.text()]).toEqual([500, "Internal error"]);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      chmodSync(unreadable, 0o644);
      logged.mockRestore();
    }
  });
});

describe("containment", () => {
  test("serves nothing outside the root, whether reached by .., an absolute path or a symlink", async () => {
    const escapes = [
      "..%2Foutside%2Fsecret.md",
      "keylight%2F..%2F..%2Foutside%2Fsecret.md",
      encodeURIComponent(join(outside, "secret.md")),
      "keylight/escape/secret.txt",
      "keylight/escape",
      "keylight/add-gates/secret.txt",
      "keylight/add-gates/secret.md",
      "keylight/add-gates/broken.md",
      "keylight/add-gates/missing.md",
    ];
    for (const rel of escapes) {
      for (const prefix of ["/view/", "/frag/", "/raw/"]) {
        const res = await get(prefix + rel);
        const body = await res.text();
        expect([prefix + rel, res.status]).toEqual([prefix + rel, 404]);
        expect(body).not.toContain("secret\n");
        expect(body).toContain("is not under the artifact root.");
      }
    }
  });

  test("names the missing path on the 404 page, escaped, or the raw path when it cannot be decoded", async () => {
    const named = await get("/view/%3Cb%3Ex.md");
    expect(named.status).toBe(404);
    expect(await named.text()).toContain("<code>&lt;b&gt;x.md</code>");
    const undecodable = await get("/raw/%E0%A4");
    expect(undecodable.status).toBe(404);
    expect(await undecodable.text()).toContain("<code>/raw/%E0%A4</code>");
  });

  test("a path that names no file, by a symlink loop, an overlong name or a NUL, is a 404 on every route", async () => {
    for (const rel of ["keylight/add-gates/loop.md", `${"x".repeat(300)}.md`, "x%00.md"]) {
      for (const prefix of ["/view/", "/frag/", "/raw/"]) {
        const res = await get(prefix + rel);
        expect([prefix + rel, res.status]).toEqual([prefix + rel, 404]);
        await res.text();
      }
      const watched = await get(`/events?path=${rel}`);
      expect([rel, watched.status]).toEqual([rel, 404]);
      await watched.text();
    }
    for (const path of [`/assets/${"x".repeat(300)}.js`, "/assets/x%00.js"]) {
      const res = await get(path);
      expect([path, res.status]).toEqual([path, 404]);
      await res.text();
    }
  });

  test("watches nothing outside the root", async () => {
    for (const path of ["..", "keylight/escape", join(outside, "dir"), "keylight/missing"]) {
      const res = await get(`/events?path=${encodeURIComponent(path)}`);
      expect([path, res.status]).toEqual([path, 404]);
      await res.text();
    }
  });
});

describe("live updates", () => {
  test("a page's event stream opens with a retry interval", async () => {
    await using events = await openEvents("/events");
    expect(headersOf(events.res)).toMatchObject({ "content-type": "text/event-stream", "cache-control": "no-store" });
    expect(await events.until("\n\n")).toBe("retry: 1000\n\n");
  });

  test("a document's stream reports a change in its directory", async () => {
    await using events = await openEvents(`/events?path=${encodeURIComponent("keylight/empty/readme.txt")}`);
    await events.until("retry: 1000\n\n");
    const change = () => writeFileSync(join(root, "keylight", "empty", "readme.txt"), "changed");
    expect(await reportedAfter(events, "event: change\n", change)).toContain("event: change\ndata: {}\n\n");
  });

  test("every stream reports a theme change, and the stylesheet follows it", async () => {
    await text("/assets/theme.css");
    await using events = await openEvents(`/events?path=${encodeURIComponent("keylight/empty")}`);
    await events.until("retry: 1000\n\n");
    const change = () => writeFileSync(join(configDir, "theme.conf"), "dark = dim\n");
    expect(await reportedAfter(events, "event: theme\n", change)).toContain("event: theme\ndata: {}\n\n");
    expect(await text("/assets/theme.css")).toStartWith("@media (prefers-color-scheme: dark)");
  });
});

describe("startViewer", () => {
  test("an empty root says where it looked, and no themes means no theme menu", async () => {
    const empty = join(base, "empty-root");
    mkdirSync(empty);
    const at = await freePort();
    const other = startViewer({ root: empty, port: at, publicUrl: null, configDir: join(base, "no-config") });
    try {
      const body = await (await fetch(`http://127.0.0.1:${at}/`)).text();
      expect(body).toContain(`<li>No documents under <code>${escapeHtml(empty)}</code>.</li>`);
      expect(body).not.toContain('id="no-match"');
      expect(body).not.toContain("arrangement");
      expect(body).not.toContain('id="projects"');
      expect(body).not.toContain("theme-button");
      expect((await fetch(`http://127.0.0.1:${at}/`, { headers: { host: "box.example.ts.net" } })).status).toBe(421);
    } finally {
      await other.stop();
    }
  });

  test("stop ends open event streams and frees the port", async () => {
    const at = await freePort();
    const other = startViewer(optionsFor({ port: at }));
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      const res = await fetch(`http://127.0.0.1:${at}/events`);
      const body = res.body?.getReader();
      if (!body) throw new Error("the event stream has no body");
      reader = body;
      await readUntil(reader, "retry");
    } finally {
      await other.stop();
    }
    const ended = await Promise.race([
      reader.read().then(
        (chunk) => chunk.done,
        () => true,
      ),
      Bun.sleep(2000).then(() => false),
    ]);
    expect(ended).toBe(true);
    expect(await refuses("127.0.0.1", at)).toBe(true);
  });
});
