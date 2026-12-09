// The artifact viewer: serves one artifact root over loopback HTTP.

import { existsSync, type FSWatcher, readFileSync, watch } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { BUILT_IN_KINDS, builtInKind, type DocumentName, kindOfFolder, parseDocumentName } from "../core/documents";
import { EMBED_SANDBOX, escapeHtml, type OutlineItem, renderMarkdown, urlPath } from "./render";
import { type Entry, isNoSuchPath, list, lookup } from "./root";

export { relativeInRoot } from "./root";

import { loadThemes, type ThemeSet, themeCss } from "./themes";

const HERE = import.meta.dir;
const PUBLIC_DIR = join(HERE, "public");
const MERMAID_PACKAGE = join(HERE, "..", "node_modules", "mermaid");
const MERMAID_DIR = join(MERMAID_PACKAGE, "dist");

const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: https:; font-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'";

export interface ViewerOptions {
  /** Real path of the artifact root. Nothing outside it is ever served. */
  root: string;
  port: number;
  /** Base URL that printed links use. Its host is accepted alongside loopback. */
  publicUrl: string | null;
  /** Holds theme.conf and the themes directory. */
  configDir: string;
}

export interface Viewer {
  /** Ends open event streams and file watches, then stops listening. */
  stop(): Promise<void>;
}

interface Site {
  root: string;
  allowedHosts: Set<string>;
  themes: WatchedThemes;
  /** Ends each open event stream. */
  streams: Set<() => void>;
}

interface WatchedThemes {
  current(): ThemeSet;
  /** Called after the config directory changes. */
  listeners: Set<() => void>;
  close(): void;
}

/** Where a viewer answers what it is, so a program on the port that is not one is never taken for one. */
export const PING_PATH = "/__ping";

export interface Ping {
  app: "keylight-viewer";
  /** The artifact root it serves. */
  root: string;
  pid: number;
}

export function isViewerPing(body: unknown): body is Ping {
  return typeof body === "object" && body !== null && (body as Partial<Ping>).app === "keylight-viewer";
}

/** The address, under the viewer's own, of the page for a document or directory at `rel` below the root. */
export function viewPath(rel: string): string {
  return `/view/${urlPath(rel)}`;
}

/** Serves `options.root`, which must exist, on loopback at `options.port` until stopped. */
export function startViewer(options: ViewerOptions): Viewer {
  const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (options.publicUrl) allowedHosts.add(new URL(options.publicUrl).hostname);
  const site: Site = { root: options.root, allowedHosts, themes: watchThemes(options.configDir), streams: new Set() };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    idleTimeout: 0, // Event streams stay open.
    fetch: (req) =>
      handle(site, req).catch((err) => {
        // Found when the request began, then removed before it was read: as missing as one never there.
        if (isNoSuchPath(err)) return notFound(site, new URL(req.url).pathname);
        console.error(err);
        return new Response("Internal error", { status: 500 });
      }),
  });
  return {
    async stop() {
      for (const end of site.streams) end();
      site.themes.close();
      await server.stop(true);
    },
  };
}

function watchThemes(configDir: string): WatchedThemes {
  const listeners = new Set<() => void>();
  let cache: ThemeSet | null = null;
  let watchers: FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A request still in flight when the viewer stops must not watch again.
  let closed = false;
  const unwatch = () => {
    for (const watcher of watchers) watcher.close();
    watchers = [];
  };
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      cache = null;
      // Watch again from scratch, so a themes directory created later is seen.
      unwatch();
      for (const notify of listeners) notify();
    }, 150);
  };
  return {
    listeners,
    current() {
      if (!watchers.length && !closed) {
        for (const dir of [configDir, join(configDir, "themes")]) {
          if (existsSync(dir)) watchers.push(watch(dir, changed));
        }
      }
      // Without a watcher (no config directory yet) nothing would refresh a cache.
      if (!cache || !watchers.length) cache = loadThemes(configDir);
      return cache;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      unwatch();
    },
  };
}

function themePicker(set: ThemeSet): string {
  if (!set.themes.length) return "";
  const choice = (name: string, label: string, swatch: string, hint = "") =>
    `<button type="button" class="theme-choice" role="menuitemradio" aria-checked="false" data-theme-choice="${escapeHtml(name)}">` +
    `${swatch}<span class="name">${escapeHtml(label)}</span>${hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ""}</button>`;
  const group = (kind: "dark" | "light", title: string) => {
    const items = set.themes
      .filter((t) => t.kind === kind)
      .map((t) =>
        choice(
          t.name,
          t.label,
          `<span class="swatch" style="background:${t.colors.bg};color:${t.colors.blue}"></span>`,
        ),
      );
    return items.length ? `<div class="theme-group">${title}</div>${items.join("")}` : "";
  };
  return (
    '<button type="button" class="theme-button" id="theme-button" popovertarget="theme-menu" aria-label="Theme" title="Theme"><span class="theme-glyph"></span></button>' +
    '<div class="theme-menu" id="theme-menu" popover role="menu" aria-label="Theme">' +
    choice("", "Auto", '<span class="swatch auto"></span>', "matches this device") +
    group("dark", "Dark") +
    group("light", "Light") +
    "</div>"
  );
}

const KINDS = BUILT_IN_KINDS.map(({ kind }) => kind);
const docKind = (name: string) => parseDocumentName(name, KINDS);
const kindLabel = (kind: string) => builtInKind(kind)?.label ?? kind;

interface Task {
  rel: string;
  name: string;
  /** The project folder holding the task, or "" for a task directly under the root. */
  project: string;
  mtime: number;
  files: Entry[];
}

/**
 * Every task, newest first. A child of the root that directly holds documents is a task with no project; any other
 * child is a project, and each of its children that directly holds documents is one of its tasks.
 */
function scanTasks(root: string): Task[] {
  const tasks: Task[] = [];
  for (const child of list(root, root)) {
    if (child.kind !== "dir") continue;
    const entries = list(root, child.abs);
    const task = taskFrom(child, "", entries);
    if (task) tasks.push(task);
    else tasks.push(...projectTasks(root, child, entries));
  }
  return byRecency(tasks);
}

/** The tasks among a project's `entries`. */
function projectTasks(root: string, project: Entry, entries: Entry[]): Task[] {
  const tasks: Task[] = [];
  for (const child of entries) {
    const task = child.kind === "dir" ? taskFrom(child, project.name, list(root, child.abs)) : null;
    if (task) tasks.push(task);
  }
  return tasks;
}

/**
 * The tasks of the project `dir` names, newest first, or null when it is not a project: not one folder below the
 * root, or a task.
 */
function projectAt(root: string, dir: Entry): Task[] | null {
  if (!dir.rel || dir.rel.includes(sep)) return null;
  const entries = list(root, dir.abs);
  return taskFrom(dir, "", entries) ? null : byRecency(projectTasks(root, dir, entries));
}

function byRecency(tasks: Task[]): Task[] {
  return tasks.sort((a, b) => b.mtime - a.mtime);
}

/** The task `dir` holds, given its `entries`, or null when it directly holds no documents. */
function taskFrom(dir: Entry, project: string, entries: Entry[]): Task | null {
  const files = entries.filter((e) => e.kind !== "dir");
  if (!files.some((f) => f.kind === "doc")) return null;
  return {
    rel: dir.rel,
    name: readableName(dir.abs, files) ?? dir.name,
    project,
    mtime: Math.max(...files.map((f) => f.mtime)),
    files,
  };
}

/** Directories named by ID get a readable name from the first numbered document with a slug. */
function readableName(dir: string, entries: Entry[]): string | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(basename(dir))) return undefined;
  return entries.map((e) => docKind(e.name)?.slug).find(Boolean);
}

const modificationTimeTitleFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

function renderModificationTime(mtime: number): string {
  const date = new Date(mtime);
  const datetime = escapeHtml(date.toISOString());
  const title = escapeHtml(modificationTimeTitleFormat.format(date));
  return `<time datetime="${datetime}" title="${title}">${escapeHtml(ago(mtime))}</time>`;
}

function ago(mtime: number): string {
  const s = Math.max(0, (Date.now() - mtime) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 45) return `${Math.round(s / 86400)}d ago`;
  return new Date(mtime).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function entryHref(e: Entry): string {
  return e.kind === "doc" || e.kind === "dir" ? viewPath(e.rel) : `/raw/${urlPath(e.rel)}`;
}

const SIDEBAR_TOGGLE =
  '<button type="button" class="sidebar-toggle" id="sidebar-toggle" aria-controls="sidebar" aria-expanded="true" ' +
  'aria-label="Toggle the sidebar" title="Toggle the sidebar (\u2318B)">' +
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
  '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 2.75v10.5"/></svg></button>';

const SIDEBAR_RESIZER =
  '<div class="sidebar-resizer" id="sidebar-resizer" role="separator" aria-orientation="vertical" ' +
  'aria-label="Resize the sidebar" title="Drag to resize, double-click to reset" tabindex="0"></div>';

/**
 * The asset path prefix for the installed Mermaid, named by its version so a release
 * change gives the module and its diagram chunks new URLs. Read on each use because
 * `bun install` can replace Mermaid under a running viewer. Null while an install
 * has it removed, so pages still render and only diagrams fail.
 */
function mermaidPrefix(): string | null {
  try {
    const { version } = JSON.parse(readFileSync(join(MERMAID_PACKAGE, "package.json"), "utf8"));
    return `mermaid/${version}/`;
  } catch {
    return null;
  }
}

function shell(
  site: Site,
  opts: { title: string; crumbs: string; sidebar?: string; main: string; docPath?: string },
): string {
  const hasSidebar = Boolean(opts.sidebar);
  const mermaid = mermaidPrefix();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(opts.title)}</title>
<link rel="stylesheet" href="/assets/app.css">
<link rel="stylesheet" href="/assets/theme.css" id="theme-css">
<script src="/assets/prefs-init.js"></script>
<script type="module" src="/assets/app.js"></script>
</head>
<body class="${hasSidebar ? "with-sidebar" : "no-sidebar"}"${mermaid ? ` data-mermaid="/assets/${mermaid}mermaid.esm.min.mjs"` : ""}${opts.docPath ? ` data-doc="${escapeHtml(opts.docPath)}"` : ""}>
<header class="topbar">
  ${hasSidebar ? SIDEBAR_TOGGLE : ""}
  <nav class="crumbs" aria-label="Location">${opts.crumbs}</nav>
  <span class="live" id="live" hidden>live</span>
  ${themePicker(site.themes.current())}
</header>
${hasSidebar ? `<aside class="sidebar" id="sidebar">${opts.sidebar}</aside>${SIDEBAR_RESIZER}<div class="scrim" id="scrim"></div>` : ""}
<main class="main" id="main">${opts.main}</main>
</body>
</html>`;
}

function crumbs(rel: string, taskName?: string): string {
  const parts = rel ? rel.split(sep) : [];
  let acc = "";
  const links = parts.map((part, i) => {
    acc = acc ? join(acc, part) : part;
    const last = i === parts.length - 1;
    const label = escapeHtml(taskName && i === parts.length - 2 ? taskName : part);
    return last ? `<span class="here">${label}</span>` : `<a href="${viewPath(acc)}">${label}</a>`;
  });
  return ['<a href="/" class="home">Artifacts</a>', ...links].join('<span class="sep">/</span>');
}

/**
 * Where an entry sits in a task's file list: numbered documents in the order they were written, then the folders
 * and unnumbered documents of built-in kinds in workflow order, then everything else.
 */
function fileRank(e: Entry): [group: number, position: number] {
  if (e.kind !== "dir" && /^\d+-/.test(e.name)) return [0, 0];
  const kind = e.kind === "dir" ? kindOfFolder(e.name) : builtInKind(docKind(e.name)?.kind ?? "");
  return kind ? [1, BUILT_IN_KINDS.indexOf(kind)] : [2, 0];
}

function fileLabel(e: Entry, number: string): string {
  if (e.kind === "dir") return kindOfFolder(e.name)?.folder?.label ?? `${e.name}/`;
  const doc = docKind(e.name);
  return doc ? kindLabel(doc.kind) : e.name.replace(/\.(md|mdx)$/, "").slice(number ? number.length + 1 : 0);
}

function fileList(entries: Entry[], current: string): string {
  const ranked = entries.map((e) => ({ e, rank: fileRank(e) }));
  ranked.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1]);
  const items = ranked.map(({ e }) => {
    const number = e.kind === "dir" ? "" : (/^(\d+)-/.exec(e.name)?.[1] ?? "");
    const opensHere = e.kind === "doc" || e.kind === "dir";
    const active = e.rel === current ? ' class="active" aria-current="page"' : "";
    const external = opensHere ? "" : ' target="_blank" rel="noopener"';
    return (
      `<li><a href="${entryHref(e)}"${active}${external} title="${escapeHtml(e.name)}">` +
      `<span class="num">${number}</span><span class="label">${escapeHtml(fileLabel(e, number))}</span>` +
      `${opensHere ? "" : `<span class="tag">${e.kind}</span>`}</a></li>`
    );
  });
  return `<ul class="files">${items.join("")}</ul>`;
}

function outlineList(outline: OutlineItem[]): string {
  // Documents start their sections at different levels (outlines at h2, design
  // docs at h3), so show the two highest levels in use below the title.
  const sections = outline.filter((h) => h.level > 1);
  const top = Math.min(...sections.map((h) => h.level));
  const shown = sections.filter((h) => h.level <= top + 1);
  const link = (h: OutlineItem) => `<a href="#${h.id}">${escapeHtml(h.text)}</a>`;
  const items: string[] = [];
  for (let i = 0; i < shown.length; ) {
    const head = shown[i++]!;
    if (head.level > top) {
      items.push(`<li class="l3">${link(head)}</li>`);
      continue;
    }
    const under: string[] = [];
    if (head.foldable) while (shown[i] && shown[i]!.level > top) under.push(`<li class="l3">${link(shown[i++]!)}</li>`);
    items.push(
      under.length
        ? `<li class="l2"><details open><summary><span class="fold-mark" aria-hidden="true"></span>${link(head)}</summary>` +
            `<ul>${under.join("")}</ul></details></li>`
        : `<li class="l2">${link(head)}</li>`,
    );
  }
  return items.length ? `<ul class="outline">${items.join("")}</ul>` : "";
}

interface DocView {
  title: string;
  html: string;
  files: string;
  outline: string;
  version: string;
}

async function docView(root: string, doc: Entry): Promise<{ view: DocView; entries: Entry[] }> {
  const rendered = renderMarkdown(await Bun.file(doc.abs).text(), doc.abs, root);
  // Listed after the read, so a file added during it still appears: the page's
  // change stream opens only once the response arrives.
  const entries = list(root, dirname(doc.abs));
  return {
    entries,
    view: {
      title: rendered.title,
      html: rendered.html,
      files: fileList(entries, doc.rel),
      outline: outlineList(rendered.outline),
      version: `${doc.mtime}-${doc.size}`,
    },
  };
}

async function docPage(site: Site, doc: Entry): Promise<string> {
  const { view, entries } = await docView(site.root, doc);
  return shell(site, {
    title: view.title,
    crumbs: crumbs(doc.rel, readableName(dirname(doc.abs), entries)),
    sidebar:
      `<section><h2>Files</h2><div id="files">${view.files}</div></section>` +
      `<section><h2>On this page</h2><div id="outline">${view.outline}</div></section>`,
    main: `<article class="doc" id="doc" data-version="${view.version}">${view.html}</article>`,
    docPath: urlPath(doc.rel),
  });
}

function dirPage(site: Site, dir: Entry): string {
  const entries = list(site.root, dir.abs);
  const rows = entries.map(
    (e) =>
      `<li><a href="${entryHref(e)}"><span class="label">${escapeHtml(e.name)}${e.kind === "dir" ? "/" : ""}</span>` +
      `<span class="when">${renderModificationTime(e.mtime)}</span></a></li>`,
  );
  return shell(site, {
    title: dir.name,
    crumbs: crumbs(dir.rel),
    main: `<div class="listing"><h1>${escapeHtml(readableName(dir.abs, entries) ?? dir.name)}</h1><ul class="rows">${rows.join("") || "<li>No documents here.</li>"}</ul></div>`,
  });
}

interface CardOptions {
  /** Link the task's project from the card, in a list that spans projects. */
  showProject?: boolean;
  /** Hidden until its group shows all its tasks. */
  beyond?: boolean;
}

function taskCard(t: Task, { showProject = false, beyond = false }: CardOptions = {}): string {
  // A kind kept in its own folder is a minor one: its documents count among the other files.
  const main = t.files
    .map((f) => ({ f, doc: docKind(f.name) }))
    .filter((x): x is { f: Entry; doc: DocumentName } => x.doc !== null && !builtInKind(x.doc.kind)?.folder);
  // One chip per main document kind, pointing at the latest document of that kind.
  const byKind = new Map(main.map((x) => [x.doc.kind, x.f]));
  const chips = [...byKind].map(
    ([kind, f]) => `<a class="chip" href="${entryHref(f)}">${escapeHtml(kindLabel(kind))}</a>`,
  );
  const other = t.files.length - main.length;
  const search = escapeHtml(`${t.name} ${t.project} ${t.rel}`.toLowerCase());
  const project =
    showProject && t.project
      ? `<a class="task-project" href="${viewPath(t.project)}">${escapeHtml(t.project)}</a> &middot; `
      : "";
  return (
    `<li class="task${beyond ? " beyond" : ""}" data-search="${search}"><div class="task-head">` +
    `<a class="task-name" href="${viewPath(t.rel)}">${escapeHtml(t.name)}</a>` +
    `<span class="when">${project}${renderModificationTime(t.mtime)}</span></div>` +
    `<div class="chips">${chips.join("")}${other > 0 ? `<a class="chip more" href="${viewPath(t.rel)}">+${other}</a>` : ""}</div></li>`
  );
}

/** How many tasks a group shows before "Show all". */
const GROUP_SHOWN = 5;
/** The fewest tasks a group needs before it holds any back, so "Show all" never reveals just one. */
const GROUP_LIMITED_FROM = GROUP_SHOWN + 2;

const ARRANGEMENT_TOGGLE =
  '<div class="arrangement" role="group" aria-label="Arrange tasks">' +
  '<button type="button" data-arrangement-choice="recent" aria-pressed="true">Recent</button>' +
  '<button type="button" data-arrangement-choice="projects" aria-pressed="false">By project</button></div>';

/** The tasks, newest first, grouped by project: projects by their newest task, and tasks with no project last. */
function projectGroups(tasks: Task[]): string {
  const byProject = new Map<string, Task[]>();
  for (const t of tasks) {
    const members = byProject.get(t.project);
    if (members) members.push(t);
    else byProject.set(t.project, [t]);
  }
  const loose = byProject.get("");
  byProject.delete("");
  const groups = [...byProject].map(([project, members]) => projectGroup(project, members));
  if (loose) groups.push(projectGroup("", loose));
  return `<div class="projects" id="projects">${groups.join("")}</div>`;
}

function projectGroup(project: string, tasks: Task[]): string {
  const limited = tasks.length >= GROUP_LIMITED_FROM;
  const cards = tasks.map((t, i) => taskCard(t, { beyond: limited && i >= GROUP_SHOWN }));
  const name = project ? escapeHtml(project) : "No project";
  const count = `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}`;
  return (
    `<section class="project"><div class="project-head">` +
    `<button type="button" class="project-fold" aria-expanded="true"><span class="fold-mark" aria-hidden="true"></span>` +
    `<span class="project-name">${name}</span><span class="project-meta"><span class="project-count">${count}</span>` +
    ` &middot; ${renderModificationTime(tasks[0]?.mtime ?? 0)}</span></button>` +
    (project
      ? `<a class="project-open" href="${viewPath(project)}" aria-label="Open ${name}" title="Open ${name}">&rarr;</a>`
      : "") +
    `</div><ul class="tasks project-tasks">${cards.join("")}</ul>` +
    (limited ? `<button type="button" class="show-all">Show all ${tasks.length}</button>` : "") +
    "</section>"
  );
}

/**
 * A heading over the filter and the task cards, newest first, or `empty` when there are no tasks. Tasks from across
 * projects show their project and can also be arranged by project.
 */
function taskListing(heading: string, tasks: Task[], acrossProjects: boolean, empty: string): string {
  const cards = tasks.map((t) => taskCard(t, { showProject: acrossProjects }));
  const arrangeable = acrossProjects && cards.length > 0;
  return (
    `<div class="listing${arrangeable ? " arrangeable" : ""}">` +
    `<div class="listing-head"><h1>${escapeHtml(heading)}</h1>${arrangeable ? ARRANGEMENT_TOGGLE : ""}</div>` +
    `<input id="filter" class="filter" type="search" placeholder="Filter ${tasks.length} tasks" autocomplete="off">` +
    `<ul class="tasks" id="tasks">${cards.join("") || `<li>${empty}</li>`}</ul>` +
    (arrangeable ? projectGroups(tasks) : "") +
    (cards.length ? `<p class="no-match" id="no-match" aria-live="polite"></p>` : "") +
    `</div>`
  );
}

function indexPage(site: Site): string {
  return shell(site, {
    title: "Artifacts",
    crumbs: '<span class="here home">Artifacts</span>',
    main: taskListing("Tasks", scanTasks(site.root), true, `No documents under <code>${escapeHtml(site.root)}</code>.`),
  });
}

function projectPage(site: Site, project: Entry, tasks: Task[]): string {
  return shell(site, {
    title: project.name,
    crumbs: crumbs(project.rel),
    main: taskListing(project.name, tasks, false, "No tasks in this project."),
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": PAGE_CSP,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function notFound(site: Site, what: string): Response {
  return html(
    shell(site, {
      title: "Not found",
      crumbs: crumbs(""),
      main: `<div class="listing"><h1>Not found</h1><p><code>${escapeHtml(what)}</code> is not under the artifact root.</p></div>`,
    }),
    404,
  );
}

function decodePath(pathname: string, prefix: string): string | null {
  try {
    return decodeURIComponent(pathname.slice(prefix.length)).replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Event stream: theme changes for every page, plus file changes in `dir` for documents. */
function events(site: Site, dir: string | null, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let end = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          end();
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Watch the directory, not the file: editors and agents often replace
      // a file by renaming a new one over it, which a file watch misses.
      const watcher = dir
        ? watch(dir, () => {
            clearTimeout(timer);
            timer = setTimeout(() => send("event: change\ndata: {}\n\n"), 120);
          })
        : null;
      const onTheme = () => send("event: theme\ndata: {}\n\n");
      site.themes.listeners.add(onTheme);
      const beat = setInterval(() => send(": keepalive\n\n"), 20_000);
      end = () => {
        clearTimeout(timer);
        clearInterval(beat);
        site.themes.listeners.delete(onTheme);
        watcher?.close();
        site.streams.delete(end);
        try {
          controller.close();
        } catch {
          // The client already closed it.
        }
      };
      site.streams.add(end);
      signal.addEventListener("abort", end);
      send("retry: 1000\n\n");
    },
    cancel() {
      end();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" },
  });
}

type RouteHandler = (site: Site, req: Request, url: URL) => Response | Promise<Response>;
type Route = ({ path: string } | { prefix: string }) & { serve: RouteHandler };

// The first matching route serves the request.
const ROUTES: Route[] = [
  { path: "/", serve: (site) => html(indexPage(site)) },
  {
    path: PING_PATH,
    serve: (site) => Response.json({ app: "keylight-viewer", root: site.root, pid: process.pid } satisfies Ping),
  },
  // Generated, so it comes before the files under /assets/.
  { path: "/assets/theme.css", serve: serveThemeCss },
  { prefix: "/assets/", serve: serveAsset },
  { path: "/events", serve: serveEvents },
  artifactRoute("/view/", serveView),
  artifactRoute("/frag/", serveFragment),
  artifactRoute("/raw/", serveRaw),
];

async function handle(site: Site, req: Request): Promise<Response> {
  // Reject requests addressed to a name we don't serve (DNS rebinding).
  const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
  if (!site.allowedHosts.has(host)) return new Response("Unknown host", { status: 421 });
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const url = new URL(req.url);
  const path = url.pathname;
  const route = ROUTES.find((r) => ("path" in r ? path === r.path : path.startsWith(r.prefix)));
  return route ? route.serve(site, req, url) : notFound(site, path);
}

function serveThemeCss(site: Site): Response {
  return new Response(themeCss(site.themes.current()), {
    headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" },
  });
}

/** A file of the installed Mermaid, asked for under its version's prefix. */
function mermaidAsset(rel: string): Entry | null {
  const prefix = mermaidPrefix();
  return prefix !== null && rel.startsWith(prefix) ? lookup(MERMAID_DIR, rel.slice(prefix.length)) : null;
}

function serveAsset(_site: Site, _req: Request, url: URL): Response {
  const rel = decodePath(url.pathname, "/assets/");
  if (rel === null) return new Response("Bad path", { status: 400 });
  const fromMermaid = rel.startsWith("mermaid/");
  const asset = fromMermaid ? mermaidAsset(rel) : lookup(PUBLIC_DIR, rel);
  if (!asset || asset.kind === "dir") return new Response("Not found", { status: 404 });
  return new Response(Bun.file(asset.abs), {
    headers: { "cache-control": fromMermaid ? "public, max-age=604800" : "no-cache" },
  });
}

function serveEvents(site: Site, req: Request, url: URL): Response {
  const watched = url.searchParams.get("path");
  if (watched === null) return events(site, null, req.signal);
  const found = lookup(site.root, watched);
  if (!found) return new Response("Not found", { status: 404 });
  return events(site, found.kind === "dir" ? found.abs : dirname(found.abs), req.signal);
}

/** A route for the file or directory named by the path after `prefix`, when it is inside the root. */
function artifactRoute(prefix: string, serve: (site: Site, entry: Entry) => Response | Promise<Response>): Route {
  return {
    prefix,
    serve: (site, _req, url) => {
      const rel = decodePath(url.pathname, prefix);
      const found = rel === null ? null : lookup(site.root, rel);
      return found ? serve(site, found) : notFound(site, rel ?? url.pathname);
    },
  };
}

async function serveView(site: Site, found: Entry): Promise<Response> {
  if (found.kind === "dir") {
    const project = projectAt(site.root, found);
    return html(project ? projectPage(site, found, project) : dirPage(site, found));
  }
  if (found.kind === "doc") return html(await docPage(site, found));
  return Response.redirect(`/raw/${urlPath(found.rel)}`, 302);
}

async function serveFragment(site: Site, found: Entry): Promise<Response> {
  if (found.kind !== "doc") return new Response("Not a document", { status: 400 });
  return Response.json((await docView(site.root, found)).view, { headers: { "cache-control": "no-store" } });
}

function serveRaw(_site: Site, found: Entry): Response {
  if (found.kind === "dir") return Response.redirect(viewPath(found.rel), 302);
  const file = Bun.file(found.abs);
  const headers: Record<string, string> = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  // HTML, SVG and other XML documents can run their own scripts. Sandboxing
  // the document itself (not just the iframe) keeps them away from the viewer
  // even when opened in their own tab.
  if (/html|xml/.test(file.type)) headers["content-security-policy"] = `sandbox ${EMBED_SANDBOX}`;
  return new Response(file, { headers });
}
