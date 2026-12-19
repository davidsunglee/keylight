import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { tempDir } from "../cli/test/support";
import { BUILT_IN_KINDS } from "../core/documents";

const root = join(import.meta.dir, "..");
const pluginDir = join(root, "plugin");
const realPluginDir = realpathSync(pluginDir);

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

function linkTargets(markdown: string): string[] {
  const md = new MarkdownIt({ html: true });
  md.normalizeLink = (url) => url;
  const targets: string[] = [];
  const visit = (tokens: Token[]) => {
    for (const token of tokens) {
      const target = token.attrGet("href") ?? token.attrGet("src");
      if (target !== null) targets.push(target);
      if (token.children) visit(token.children);
    }
  };
  visit(md.parse(markdown, {}));
  return targets;
}

const EXTERNAL = /^([a-z][a-z0-9+.-]*:|\/\/|#)/i;
const TEMPLATE_PLACEHOLDER = /^\{[A-Za-z_]+\}$/;

function linkPath(target: string): string {
  const path = target.replace(/[?#].*$/, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // A % that starts no escape is part of the file name.
  }
}

function linkProblem(file: string, target: string): string | undefined {
  if (EXTERNAL.test(target) || TEMPLATE_PLACEHOLDER.test(target)) return undefined;
  const path = resolve(dirname(file), linkPath(target));
  // Codex installs a copy of plugin/, so a link that leaves it, as written or
  // through a symlink, breaks once installed.
  if (!path.startsWith(pluginDir + sep)) return "leaves plugin/";
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return "does not exist";
  }
  if (!real.startsWith(realPluginDir + sep)) return "leaves plugin/";
  return undefined;
}

describe("skill links", () => {
  test("every relative link in a skill resolves to a file inside the plugin", () => {
    const files = [...new Bun.Glob("plugin/skills/**/*.md").scanSync({ cwd: root })].sort();
    expect(files.length).toBeGreaterThan(0);
    const broken: string[] = [];
    for (const file of files) {
      const absolute = join(root, file);
      for (const target of linkTargets(readFileSync(absolute, "utf8"))) {
        const problem = linkProblem(absolute, target);
        if (problem) broken.push(`${file}: (${target}) ${problem}`);
      }
    }
    expect(broken).toEqual([]);
  });
});

describe("reviewer launch", () => {
  const startup = '{"appServerVersion":"0.175.0","configRequirements":{"requirements":null}}';
  function launch(
    report: string,
    args: readonly string[] = ["review"],
    servers: Record<string, { enabled?: boolean }> = {},
    acceptsOverrides = true,
  ) {
    using worktree = tempDir();
    writeFileSync(
      join(worktree.path, "codex"),
      `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const args = Bun.argv.slice(2);
if (args[0] === "exec") console.log(args.join("\\n"));
else if (args[1] === "--print-startup-config") console.log(process.env.STARTUP_REPORT);
else {
  const servers = JSON.parse(process.env.MCP_SERVERS ?? "{}");
  if (process.env.ACCEPTS_OVERRIDES === "true") {
    const switches = args.find((arg) => arg.startsWith("mcp_servers=")) ?? "";
    for (const [name, options] of Object.entries(servers))
      if (switches.includes(JSON.stringify(name) + "={enabled=false}")) options.enabled = false;
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
    if (request.id === 2)
      console.log(JSON.stringify({ id: 2, result: { config: { mcp_servers: servers } } }));
  }
}
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(worktree.path, "sh"),
      `#!/bin/sh
case "$1" in
  */check-system-rules.sh)
    [ "$2" = /etc/codex ] || exit 64
    exec /bin/sh "$1" "$FIXTURE_SYSTEM_CONFIG"
    ;;
  *) exec /bin/sh "$@" ;;
esac
`,
      { mode: 0o755 },
    );
    return Bun.spawnSync(
      ["/bin/sh", join(pluginDir, "skills/review-loop/scripts/reviewer.sh"), worktree.path, ...args],
      {
        env: {
          ...process.env,
          PATH: `${worktree.path}:${process.env.PATH}`,
          FIXTURE_SYSTEM_CONFIG: join(worktree.path, "system"),
          STARTUP_REPORT: report,
          MCP_SERVERS: JSON.stringify(servers),
          ACCEPTS_OVERRIDES: String(acceptsOverrides),
        },
      },
    );
  }

  test.each([{ args: ["review"] }, { args: ["resume", "thread-id", "review"] }])(
    "pins the reviewer flags for $args",
    ({ args }) => {
      const result = launch(startup, args, { "project.tools": {}, local_fs: { enabled: true } });
      expect(result.exitCode).toBe(0);
      const argv = result.stdout.toString().trimEnd().split("\n");
      expect(argv.slice(3)).toEqual([
        "-s",
        "read-only",
        "-c",
        'approval_policy="never"',
        "-c",
        "notify=[]",
        "--ignore-rules",
        "--disable",
        "apps",
        "--disable",
        "plugins",
        "--disable",
        "hooks",
        "--disable",
        "skill_mcp_dependency_install",
        "-c",
        "tools.experimental_request_user_input.enabled=false",
        "-c",
        'mcp_servers={"project.tools"={enabled=false},"local_fs"={enabled=false}}',
        ...args,
      ]);
    },
  );

  test.each([
    '{"appServerVersion":"0.175.0","configRequirements":{"requirements":{"allowedApprovalPolicies":["on-request"]}}}',
    '{"appServerVersion":"0.174.0","configRequirements":{"requirements":{}}}',
    '{"appServerVersion":"0.174.0","configRequirements":{}}',
    "null",
  ])("refuses to execute with startup report %s", (report) => {
    const result = launch(report);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("Cannot verify read-only, never-approval reviewer execution");
  });

  test("refuses to launch while any inherited MCP server remains enabled", () => {
    const result = launch(startup, ["review"], { writer: { enabled: true } }, false);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("Cannot verify that the reviewer has no enabled MCP servers");
  });

  test("checks system rule discovery through a symlinked rules directory", () => {
    using folder = tempDir();
    const script = join(pluginDir, "skills/review-loop/scripts/check-system-rules.sh");
    const config = join(folder.path, "codex");
    const rules = join(folder.path, "relocated");
    const check = () => Bun.spawnSync(["sh", script, config]);
    expect(check().exitCode).toBe(0);

    mkdirSync(config);
    mkdirSync(rules);
    symlinkSync(rules, join(config, "rules"));
    const nonRule = join(rules, "README.txt");
    writeFileSync(nonRule, "");
    symlinkSync(nonRule, join(rules, "linked.rules"));
    expect(check().exitCode).toBe(0);
    writeFileSync(join(rules, ".system.rules"), "");

    const rejected = check();
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("Cannot verify the reviewer's system command rules");
  });
});

describe("document kinds", () => {
  test("the kinds table in TASKS.md lists exactly the built-in kinds, in order", () => {
    const tasks = readFileSync(join(pluginDir, "skills/keylight/TASKS.md"), "utf8");
    const table = tasks.slice(tasks.indexOf("| Kind | Document |")).split("\n\n")[0]!;
    const listed = [...table.matchAll(/^\| `([a-z-]+)` \|/gm)].map((row) => row[1]);
    expect(listed).toEqual(BUILT_IN_KINDS.map(({ kind }) => kind));
  });
});

describe("plugin manifests", () => {
  const pkg = readJson("package.json");
  const claude = readJson("plugin/.claude-plugin/plugin.json");
  const codex = readJson("plugin/.codex-plugin/plugin.json");
  const marketplace = readJson(".agents/plugins/marketplace.json");

  test("both plugin manifests carry the package version", () => {
    expect(claude.version).toBe(pkg.version);
    expect(codex.version).toBe(pkg.version);
  });

  test("both plugin manifests name the same plugin", () => {
    expect(codex.name).toBe(claude.name);
  });

  test("the marketplace lists the plugin by its name and directory", () => {
    const plugins = marketplace.plugins as { name: string; source: { path: string } }[];
    const entry = plugins.find((plugin) => plugin.name === claude.name);
    expect(entry).toBeDefined();
    expect(relative(root, resolve(root, entry!.source.path))).toBe("plugin");
  });
});
