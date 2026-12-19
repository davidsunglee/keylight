// What makes a Codex reviewer safe to start: no managed requirements or
// system command rules Keylight cannot see, and no inherited MCP server or
// hook left enabled. Codex reports its effective configuration through its
// app server, so each check asks it with the overrides the launch will use.
// Run as a command, it prints the headless launcher's verified arguments.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { CODEX_QUESTION_TOOL_OFF } from "./harness";

type Env = Record<string, string | undefined>;

const FEATURES = ["--disable", "apps", "--disable", "plugins", "--disable", "skill_mcp_dependency_install"];
/** The headless reviewer runs no hooks at all. */
const HEADLESS_FEATURES = [...FEATURES.slice(0, 4), "--disable", "hooks", ...FEATURES.slice(4)];
const HEADLESS_BASE = [...HEADLESS_FEATURES, ...CODEX_QUESTION_TOOL_OFF];

const STARTUP_PROBLEM =
  "Cannot verify read-only, never-approval reviewer execution. The Codex startup report must explicitly show no managed requirements.";
const MCP_PROBLEM =
  "Cannot verify that the reviewer has no enabled MCP servers. Use an approved Codex host with verifiable reviewer configuration.";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An app server for `cwd` under `overrides`, answering one request at a time. */
async function withAppServer<T>(
  cwd: string,
  env: Env,
  overrides: string[],
  use: (request: (method: string, params: object) => Promise<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  const server = Bun.spawn(["codex", "app-server", "--stdio", ...overrides], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
  });
  const lines = createInterface({ input: Readable.from(server.stdout) })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params: object) => {
    const sent = ++id;
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: sent, method, params })}\n`);
    server.stdin.flush();
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error("Codex closed its reply stream");
      const response: unknown = JSON.parse(next.value);
      if (!record(response) || response.id !== sent) continue;
      if (!record(response.result)) throw new Error(`Codex could not answer ${method}`);
      return response.result;
    }
  };
  try {
    await request("initialize", { clientInfo: { name: "keylight-reviewer", version: "1" } });
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    return await use(request);
  } finally {
    server.stdin.end();
    server.kill();
    await server.exited;
  }
}

/** The effective configuration, with the names of the MCP servers it leaves enabled. */
async function readConfig(request: (method: string, params: object) => Promise<Record<string, unknown>>, cwd: string) {
  const { config } = await request("config/read", { cwd });
  if (!record(config)) throw new Error("Missing reviewer configuration");
  const servers = config.mcp_servers ?? {};
  if (!record(servers)) throw new Error("Invalid MCP server table");
  const enabled = Object.entries(servers).flatMap(([name, options]) => {
    if (!record(options) || (options.enabled !== undefined && typeof options.enabled !== "boolean"))
      throw new Error("Invalid MCP server settings");
    if (options.enabled === false) return [];
    if (!/^[A-Za-z0-9_:@/.-]+$/.test(name)) throw new Error("Unsupported MCP server name");
    return [name];
  });
  return { config, enabled };
}

/** The keys of the enabled hooks that do not come from the launch's own flags. */
async function inheritedHooks(
  request: (method: string, params: object) => Promise<Record<string, unknown>>,
  cwd: string,
) {
  const { data } = await request("hooks/list", { cwds: [cwd] });
  if (!Array.isArray(data)) throw new Error("Invalid hook list");
  return data.flatMap((entry) => {
    const hooks = record(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
    return hooks.flatMap((hook) =>
      record(hook) && hook.enabled !== false && hook.source !== "sessionFlags" ? [String(hook.key)] : [],
    );
  });
}

/** Why Codex's managed requirements or system command rules could override the reviewer's restrictions. */
function hostPolicyProblem(cwd: string, env: Env): string | undefined {
  const startup = Bun.spawnSync(["codex", "app-server", "--print-startup-config"], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (startup.exitCode !== 0)
    return "Cannot verify the reviewer policy. Use Codex with working app-server startup configuration reporting.";
  try {
    // Startup reporting omits the contents of managed command rules.
    const report: unknown = JSON.parse(startup.stdout.toString());
    const requirements = record(report) && report.configRequirements;
    if (!record(requirements) || !("requirements" in requirements) || requirements.requirements !== null)
      return STARTUP_PROBLEM;
  } catch {
    return STARTUP_PROBLEM;
  }
  if (process.platform !== "darwin" && process.platform !== "linux")
    return "Cannot verify system command rules on this platform. Use an approved macOS or Linux reviewer host.";
  const rules = Bun.spawnSync(["sh", join(import.meta.dir, "check-system-rules.sh"), "/etc/codex"], {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  if (rules.exitCode !== 0) return rules.stderr.toString().trim();
}

/** MCP servers named as replacements that Codex leaves disabled. A dotted override into a project's server breaks the TUI. */
const disabledServers = (names: string[]) =>
  names.flatMap((name) => ["-c", `mcp_servers.${JSON.stringify(name)}={command="true",args=[],enabled=false}`]);

const disabledHooks = (keys: string[]) =>
  keys.length ? ["-c", `hooks.state={${keys.map((key) => `${JSON.stringify(key)}={enabled=false}`).join(",")}}`] : [];

export interface NativeCodexPolicy {
  checkout: string;
  /** The launch's own Codex home, holding nothing of the person's but their sign-in. */
  home: string;
  env: Env;
  /** The only directory the reviewer may write in. */
  writable: string;
  launchId: string;
  /** The launch's own hooks, as `-c` overrides. */
  hooks: string[];
}

/**
 * The arguments that give a native Codex reviewer read access everywhere,
 * write access to `writable` alone and no inherited extension, verified with
 * Codex itself. Trusting the checkout loads its project rules, which run
 * matching commands outside the sandbox, so a checkout that has them is
 * refused.
 */
export async function nativeCodexArgs(policy: NativeCodexPolicy): Promise<{ args: string[] } | { problem: string }> {
  const { checkout, home, writable, launchId, hooks } = policy;
  if (existsSync(join(checkout, ".codex", "rules")))
    return {
      problem: `${checkout} has Codex command rules in .codex/rules, which a native Codex reviewer would run outside its sandbox. Use a Claude reviewer, or review outside Rex.`,
    };
  const env = { ...policy.env, CODEX_HOME: home };
  const hostProblem = hostPolicyProblem(checkout, env);
  if (hostProblem) return { problem: hostProblem };
  // Codex merges a `-c` table into a project table of the same name, so the profile is named for its launch.
  const profile = `kl-review-${launchId}`;
  const base = [
    "-c",
    `permissions.${profile}={filesystem={":root"="read",${JSON.stringify(writable)}="write"}}`,
    "-c",
    `default_permissions="${profile}"`,
    "-c",
    'approval_policy="never"',
    // notify runs its command outside the sandbox at the end of each turn.
    "-c",
    "notify=[]",
    "-c",
    "check_for_update_on_startup=false",
    ...CODEX_QUESTION_TOOL_OFF,
    ...FEATURES,
  ];
  try {
    const inherited = await withAppServer(checkout, env, base, async (request) => ({
      servers: (await readConfig(request, checkout)).enabled,
      hooks: await inheritedHooks(request, checkout),
    }));
    const args = [...base, ...disabledServers(inherited.servers), ...disabledHooks(inherited.hooks), ...hooks];
    const problem = await withAppServer(checkout, env, args, async (request) => {
      const { config, enabled } = await readConfig(request, checkout);
      if (enabled.length) return MCP_PROBLEM;
      if ((await inheritedHooks(request, checkout)).length)
        return "Cannot disable every inherited Codex hook for the reviewer.";
      const notify = config.notify;
      if (
        config.approval_policy !== "never" ||
        config.default_permissions !== profile ||
        (Array.isArray(notify) && notify.length)
      )
        return "Codex does not report the reviewer's sandbox, approval and notification settings as given.";
    });
    return problem ? { problem } : { args };
  } catch {
    return { problem: MCP_PROBLEM };
  }
}

/** The headless launcher's features, question-tool override and MCP overrides, verified to leave no inherited server enabled. */
async function headlessArgs(cwd: string, env: Env): Promise<string[]> {
  const enabled = (overrides: string[]) =>
    withAppServer(
      cwd,
      env,
      [...HEADLESS_BASE, ...overrides],
      async (request) => (await readConfig(request, cwd)).enabled,
    );
  const inherited = await enabled([]);
  if (!inherited.length) return HEADLESS_BASE;
  const entries = inherited.map((name) => `${JSON.stringify(name)}={enabled=false}`);
  const overrides = ["-c", `mcp_servers={${entries.join(",")}}`];
  if ((await enabled(overrides)).length) throw new Error("MCP servers remain enabled");
  return [...HEADLESS_BASE, ...overrides];
}

/**
 * The headless launcher's verified arguments, or why the host's policy rules
 * the reviewer out.
 * @public
 */
export async function headlessPolicy(cwd: string, env: Env): Promise<{ args: string[] } | { problem: string }> {
  const problem = hostPolicyProblem(cwd, env);
  if (problem) return { problem };
  try {
    return { args: await headlessArgs(cwd, env) };
  } catch {
    return { problem: MCP_PROBLEM };
  }
}

if (import.meta.main) {
  const policy = await headlessPolicy(process.cwd(), process.env);
  if ("problem" in policy) {
    console.error(policy.problem);
    process.exitCode = 1;
  }
  // The launcher prepends one argument at a time.
  else console.log(policy.args.reverse().join("\n"));
}
