// Every read of a Linear ticket. Routes are tried in order until one returns
// the ticket: Linear's API when LINEAR_API_KEY is set, then the Linear
// connector of the harness keylight runs inside, then the other harness's.
// A connector route runs a one-shot session and reads each tool result
// verbatim from its event stream, never from the model's reply.

import { TaskError } from "./errors";
import { currentSession, LINEAR_TOOLS, linearCommand } from "./harness";
import { nextLine } from "./say";
import type { LaunchSettings } from "./settings";

export interface LinearIssue {
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  comments: { nodes: LinearComment[] };
}

interface LinearComment {
  body: string;
  createdAt: string;
  user: { name: string } | null;
}

/** Why one route could not read the ticket; the next route is tried. */
class RouteFailure extends Error {}

/** A connector, reading as the person, says the ticket does not exist, so no other route would find it. */
class MissingTicket extends Error {}

const MISSING = /could not find (?:referenced )?issue|entity not found/i;
const COMMENTS_PAGE = 250;
const CONNECTOR_TIMEOUT_MS = 180_000;

interface Route {
  name: string;
  read(id: string): Promise<LinearIssue>;
}

/** Reads the ticket by the first route that can, or throws with each route's reason. */
export async function fetchTicket(id: string): Promise<LinearIssue> {
  const reasons: string[] = [];
  for (const route of routes()) {
    try {
      return await route.read(id);
    } catch (err) {
      if (err instanceof MissingTicket) throw new TaskError(`Linear has no ${id}`);
      if (!(err instanceof RouteFailure)) throw err;
      reasons.push(`  ${route.name}: ${err.message}`);
    }
  }
  throw new TaskError(
    [`${id}: no way to read it from Linear.`, ...reasons, nextLine('keylight task start "what to build"')].join("\n"),
  );
}

/** The API, then the harness this command runs inside, Claude Code first when it runs inside neither. */
function routes(): Route[] {
  const harnesses: LaunchSettings["harness"][] =
    currentSession(process.env)?.name === "codex" ? ["codex", "claude"] : ["claude", "codex"];
  return [
    { name: "API", read: readFromApi },
    ...harnesses.map((harness) => ({
      name: harness === "claude" ? "Claude Code" : "Codex",
      read: (id: string) => readFromConnector(harness, id),
    })),
  ];
}

interface ApiIssue extends Omit<LinearIssue, "comments"> {
  comments: { nodes: LinearComment[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

async function readFromApi(id: string): Promise<LinearIssue> {
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new RouteFailure("LINEAR_API_KEY is not set");
  const query = `query($id: String!, $after: String) { issue(id: $id) { identifier title description url
    comments(first: ${COMMENTS_PAGE}, after: $after) { nodes { body createdAt user { name } } pageInfo { hasNextPage endCursor } } } }`;
  const nodes: LinearComment[] = [];
  let after: string | null = null;
  for (;;) {
    const issue: ApiIssue = await apiPage(key, query, { id, after });
    nodes.push(...issue.comments.nodes);
    const { hasNextPage, endCursor } = issue.comments.pageInfo;
    if (!hasNextPage) {
      const { comments: _paged, ...rest } = issue;
      return { ...rest, comments: { nodes } };
    }
    if (!endCursor) throw new RouteFailure("Linear gave no cursor for the next page of comments");
    after = endCursor;
  }
}

async function apiPage(key: string, query: string, variables: { id: string; after: string | null }): Promise<ApiIssue> {
  let res: Response;
  let payload: { data?: { issue: ApiIssue | null } | null; errors?: { message: string }[] };
  try {
    res = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: key },
      body: JSON.stringify({ query, variables }),
    });
    payload = await res.json();
  } catch (err) {
    throw new RouteFailure((err as Error).message);
  }
  const reason = payload.errors?.[0]?.message;
  // An API key can be limited to some teams, so its not-found passes on to a
  // connector, which reads as the person. Linear can also answer with part of
  // the issue alongside errors for the fields it could not read.
  const issue = payload.data?.issue;
  if (!res.ok || !issue || reason !== undefined)
    throw new RouteFailure(reason ?? (res.statusText || `status ${res.status}`));
  return issue;
}

/** One tool call and its result as the session's event stream carried them. */
interface ToolResult {
  tool: "issue" | "comments";
  /** The call's arguments, when the stream carried them. */
  input?: Record<string, unknown> | null;
  text: string;
  failed: boolean;
}

const TOOL_NAMES = { issue: "get_issue", comments: "list_comments" };

interface ConnectorRun {
  /** Claude Code offered the connector's tools to the session; Codex called one of them. */
  connected: boolean;
  results: ToolResult[];
}

const connectorPrompt = (id: string) =>
  `Read the Linear ticket ${id} with your Linear connector and nothing else. ` +
  `Call get_issue with id "${id}". Call list_comments with issueId "${id}" and limit ${COMMENTS_PAGE}, ` +
  `and while a result says hasNextPage, call it again with the cursor it gave. Then reply "done".`;

async function readFromConnector(harness: LaunchSettings["harness"], id: string): Promise<LinearIssue> {
  const { argv, env } = linearCommand(harness, connectorPrompt(id));
  if (!Bun.which(argv[0]!, { PATH: process.env.PATH })) throw new RouteFailure("not installed");
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn(argv, {
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: CONNECTOR_TIMEOUT_MS,
    });
  } catch (err) {
    throw new RouteFailure(`could not start: ${(err as Error).message}`);
  }
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (child.signalCode) throw new RouteFailure(`the session was stopped (${child.signalCode})`);
  if (child.exitCode !== 0) throw new RouteFailure(`the session exited with status ${child.exitCode}`);
  const run = harness === "claude" ? readClaudeStream(stdout) : readCodexStream(stdout);
  if (!run.connected)
    throw new RouteFailure(
      harness === "claude"
        ? `no Linear connector (expected ${LINEAR_TOOLS.claude.issue})`
        : `the session called no Linear tool (expected mcp_servers.${LINEAR_TOOLS.codex.server})`,
    );
  return issueFrom(run.results, id);
}

function events(stdout: string): Record<string, unknown>[] {
  return stdout.split("\n").flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return typeof event === "object" && event !== null ? [event as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

interface ClaudeBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

interface ClaudeEvent {
  type?: string;
  subtype?: string;
  tools?: string[];
  message?: { content?: ClaudeBlock[] };
  tool_use_result?: { content?: string | { text?: string }[] } | string;
}

/** A tool result's text: a string when Claude Code replaced it, such as with an error, or the tool's text parts. */
function claudeResultText(result: ClaudeEvent["tool_use_result"]): string {
  const content = typeof result === "string" ? result : result?.content;
  return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
}

/** The init event lists the session's tools; each result follows, in a user event, the tool call it answers. */
function readClaudeStream(stdout: string): ConnectorRun {
  const { issue, comments } = LINEAR_TOOLS.claude;
  const kinds = new Map<string | undefined, ToolResult["tool"]>([
    [issue, "issue"],
    [comments, "comments"],
  ]);
  const calls = new Map<string | undefined, Pick<ToolResult, "tool" | "input">>();
  const run: ConnectorRun = { connected: false, results: [] };
  for (const event of events(stdout) as ClaudeEvent[]) {
    if (event.type === "system" && event.subtype === "init") run.connected = event.tools?.includes(issue) ?? false;
    for (const block of event.message?.content ?? []) {
      const called = kinds.get(block.name);
      if (called) calls.set(block.id, { tool: called, input: block.input });
      const answered = event.type === "user" && calls.get(block.tool_use_id);
      if (answered)
        run.results.push({
          ...answered,
          text: claudeResultText(event.tool_use_result),
          failed: block.is_error === true,
        });
    }
  }
  return run;
}

interface CodexEvent {
  type?: string;
  item?: {
    type?: string;
    server?: string;
    tool?: string;
    status?: string;
    arguments?: Record<string, unknown> | null;
    error?: unknown;
    result?: { content?: { text?: string }[] } | null;
  };
}

/** Each finished MCP call is an item of its own, naming its server and tool. */
function readCodexStream(stdout: string): ConnectorRun {
  const { server, issue, comments } = LINEAR_TOOLS.codex;
  const run: ConnectorRun = { connected: false, results: [] };
  for (const { type, item } of events(stdout) as CodexEvent[]) {
    if (type !== "item.completed" || item?.type !== "mcp_tool_call" || item.server !== server) continue;
    if (item.tool !== issue && item.tool !== comments) continue;
    run.connected = true;
    const text = (item.result?.content ?? []).map((part) => part.text ?? "").join("");
    run.results.push({
      tool: item.tool === issue ? "issue" : "comments",
      input: item.arguments,
      text,
      failed: item.status !== "completed",
    });
  }
  return run;
}

interface ConnectorIssue {
  id: string;
  title: string;
  description?: string | null;
  url: string;
}

interface ConnectorComments {
  comments: { body: string; createdAt: string; author?: { name?: string } | null }[];
  hasNextPage?: boolean;
  cursor?: string | null;
}

/** The argument naming the ticket in each tool's call. */
const TICKET_ARG = { issue: "id", comments: "issueId" };

/**
 * The ticket from a connector's results for calls that asked for `id`: the
 * last issue read, and the pages of comments from the first page, each the
 * page the one before it pointed to, to one with no next page. Linear may
 * answer for a moved ticket under its new id, so the call, not the result,
 * ties a result to the ticket. A result that failed, was cut short or does not
 * parse fails the route, so a ticket is never seeded from part of itself.
 */
function issueFrom(all: ToolResult[], id: string): LinearIssue {
  const results = all.filter(({ tool, input }) => String(input?.[TICKET_ARG[tool]]).toUpperCase() === id);
  if (results.some(({ failed, text }) => failed && MISSING.test(text))) throw new MissingTicket();
  const issue = parsed<ConnectorIssue>(results, "issue", (value) =>
    [value.id, value.title, value.url].every((field) => typeof field === "string"),
  ).at(-1);
  if (!issue) throw new RouteFailure("the session read no ticket");
  return {
    identifier: issue.id,
    title: issue.title,
    description: issue.description ?? null,
    url: issue.url,
    comments: {
      nodes: commentPages(results)
        .flatMap((page) => page.comments)
        .map(({ body, createdAt, author }) => ({ body, createdAt, user: author?.name ? { name: author.name } : null })),
    },
  };
}

function commentPages(results: ToolResult[]): ConnectorComments[] {
  const commentResults = results.filter((result) => result.tool === "comments");
  const pages = parsed<ConnectorComments>(commentResults, "comments", (value) => Array.isArray(value.comments));
  const pageAt = new Map(commentResults.map(({ input }, i) => [String(input?.cursor ?? ""), pages[i]!]));
  const chain: ConnectorComments[] = [];
  for (let cursor = ""; ; ) {
    const page = pageAt.get(cursor);
    if (!page) throw new RouteFailure("the session did not read every comment");
    pageAt.delete(cursor);
    chain.push(page);
    if (!page.hasNextPage) return chain;
    cursor = page.cursor ?? "";
  }
}

function parsed<T extends object>(results: ToolResult[], tool: ToolResult["tool"], valid: (value: T) => boolean): T[] {
  return results
    .filter((result) => result.tool === tool)
    .map(({ text, failed }) => {
      const value = failed ? undefined : jsonObject(text);
      if (!value || !valid(value as T))
        throw new RouteFailure(`its ${TOOL_NAMES[tool]} result was cut short or unreadable: ${firstLine(text)}`);
      return value as T;
    });
}

function jsonObject(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

const firstLine = (text: string) => text.split("\n", 1)[0]!.slice(0, 120);
