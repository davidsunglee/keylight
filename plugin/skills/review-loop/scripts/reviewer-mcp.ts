import { createInterface } from "node:readline";
import { Readable } from "node:stream";

const featureArgs = [
  "--disable",
  "apps",
  "--disable",
  "plugins",
  "--disable",
  "hooks",
  "--disable",
  "skill_mcp_dependency_install",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function replyReader(stream: ReadableStream<Uint8Array>) {
  const input = Readable.from(stream, { objectMode: false });
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  return async (id: number): Promise<Record<string, unknown>> => {
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error("Codex closed its reply stream");
      const response: unknown = JSON.parse(next.value);
      if (record(response) && response.id === id) {
        if (!record(response.result)) throw new Error("Codex could not read the reviewer configuration");
        return response.result;
      }
    }
  };
}

async function enabledServers(cwd: string, overrides: string[]) {
  const appServer = Bun.spawn(["codex", "app-server", "--stdio", ...featureArgs, ...overrides], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
  });
  const reply = replyReader(appServer.stdout);
  const send = (message: object) => {
    appServer.stdin.write(`${JSON.stringify(message)}\n`);
    appServer.stdin.flush();
  };
  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "keylight-reviewer", version: "1" } },
    });
    await reply(1);
    send({ jsonrpc: "2.0", method: "initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "config/read", params: { cwd } });
    const { config } = await reply(2);
    if (!record(config)) throw new Error("Missing reviewer configuration");
    const servers = config.mcp_servers === undefined ? {} : config.mcp_servers;
    if (!record(servers)) throw new Error("Invalid MCP server table");
    return Object.entries(servers).flatMap(([name, options]) => {
      if (!record(options) || (options.enabled !== undefined && typeof options.enabled !== "boolean"))
        throw new Error("Invalid MCP server settings");
      if (options.enabled === false) return [];
      if (!/^[A-Za-z0-9_:@/.-]+$/.test(name)) throw new Error("Unsupported MCP server name");
      return [name];
    });
  } finally {
    appServer.stdin.end();
    appServer.kill();
    await appServer.exited;
  }
}

try {
  const cwd = process.cwd();
  const inherited = await enabledServers(cwd, []);
  let overrides: string[] = [];
  if (inherited.length) {
    const entries = inherited.map((name) => `${JSON.stringify(name)}={enabled=false}`);
    overrides = ["-c", `mcp_servers={${entries.join(",")}}`];
    if ((await enabledServers(cwd, overrides)).length) throw new Error("MCP servers remain enabled");
  }
  // The launcher prepends one argument at a time.
  console.log([...featureArgs, ...overrides].reverse().join("\n"));
} catch {
  console.error(
    "Cannot verify that the reviewer has no enabled MCP servers. Use an approved Codex host with verifiable reviewer configuration.",
  );
  process.exitCode = 1;
}
