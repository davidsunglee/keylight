// Seeding a task through `keylight task start` and `keylight task seed`: from
// a Linear ticket, with the global fetch answering for Linear's API and fake
// `claude` and `codex` replaying recorded connector sessions, or from a
// description, with a fake `claude` answering the naming call.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linearCommand } from "../harness";
import { atTerminal, FIXTURES, fakeHarness, keylight, scopedEnv, type TempRepo, tempRepo } from "./support";

const today = () => new Date().toISOString().slice(0, 10);
const taskFile = (repo: TempRepo, task: string) => readFileSync(join(repo.folder(task), "task.md"), "utf8");

interface Sent {
  url: string;
  init: RequestInit;
}

/** Answers every fetch with `reply` until disposed, and keeps what was sent. Runs outside any harness session. */
function linear(reply: () => Response, key: string | undefined = "lin_api_test"): Disposable & { sent: Sent[] } {
  const saved = globalThis.fetch;
  const sent: Sent[] = [];
  const fake = async (url: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(url), init });
    return reply();
  };
  globalThis.fetch = Object.assign(fake, { preconnect: saved.preconnect });
  const env = scopedEnv({ LINEAR_API_KEY: key, CODEX_THREAD_ID: undefined });
  return {
    sent,
    [Symbol.dispose]: () => {
      globalThis.fetch = saved;
      env[Symbol.dispose]();
    },
  };
}

const ISSUE = {
  identifier: "ABC-123",
  title: "Fix the flaky upload test!",
  description: "  Uploads time out on CI.  ",
  url: "https://linear.app/acme/issue/ABC-123/fix-the-flaky-upload-test",
  comments: {
    nodes: [
      { body: "Second, by nobody.", createdAt: "2026-02-02T10:00:00Z", user: null },
      { body: " First. ", createdAt: "2026-01-01T09:00:00Z", user: { name: "Ada" } },
    ],
    pageInfo: { hasNextPage: false, endCursor: "c1" },
  },
};

const noComments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };

/** ISSUE's task.md, whichever route read it. */
const issueTask = (task = "abc-123-fix-the-flaky-upload-test") =>
  [
    "---",
    `task: ${task}`,
    "repo: demo-repo",
    `created: ${today()}`,
    "ticket: ABC-123",
    `url: ${ISSUE.url}`,
    "---",
    "",
    "# ABC-123: Fix the flaky upload test!",
    "",
    `Ticket: [ABC-123](${ISSUE.url})`,
    "",
    "Uploads time out on CI.",
    "",
    "## Comments",
    "",
    "**Ada, 2026-01-01**",
    "",
    "First.",
    "",
    "**Someone, 2026-02-02**",
    "",
    "Second, by nobody.",
    "",
  ].join("\n");

/** The steps of the built-in design workflow under the claude profile, as the settings block shows them. */
const DESIGN_UNDER_CLAUDE = [
  "research-questions  opus · high",
  "  └ subagents       sonnet · high",
  "research            opus · high",
  "  └ subagents       sonnet · high",
  "tdd                 fable · high",
  "structure-outline   gpt-6.2-sol · high",
  "worktree            code",
  "implement-outline   opus · high",
  "  ├ implementer     opus · high",
  "  ├ reviewer        gpt-6.1-sol · high",
  "  └ remediator      opus · high",
  "pr                  opus · high",
];

/** The settings block `task seed` prints for ISSUE's task on the defaults. */
const issueBlock = (task = "abc-123-fix-the-flaky-upload-test") =>
  [
    `task      ${task}`,
    "ticket    ABC-123",
    "workflow  design",
    "profile   claude",
    "",
    ...DESIGN_UNDER_CLAUDE,
    "",
  ].join("\n");

const recorded = (name: string) => join(FIXTURES, "linear", `${name}.jsonl`);

/** A Codex stream of `list_comments` calls, each with the cursor it was given and the page it got. */
function codexComments(calls: { cursor?: string; page: object }[]): string {
  const issue = readFileSync(recorded("codex-ticket"), "utf8").split("\n").slice(0, 5);
  const items = calls.map(({ cursor, page }, i) =>
    JSON.stringify({
      type: "item.completed",
      item: {
        id: `item_c${i}`,
        type: "mcp_tool_call",
        server: "linear",
        tool: "list_comments",
        arguments: { issueId: "ABC-123", limit: 250, ...(cursor && { cursor }) },
        result: { content: [{ type: "text", text: JSON.stringify(page) }] },
        status: "completed",
      },
    }),
  );
  return [...issue, ...items, ""].join("\n");
}

const comment = (body: string, createdAt: string) => ({ body, createdAt, author: { name: "Ada" } });

describe.serial("keylight task start from a Linear ticket", () => {
  test("names the task after the ticket and writes its description and comments, oldest first", async () => {
    using repo = tempRepo();
    using api = linear(() => Response.json({ data: { issue: ISSUE } }));

    expect(await keylight("task", "start", "abc-123", "--no-run")).toEqual({
      code: 0,
      stdout: "Created task abc-123-fix-the-flaky-upload-test (design workflow).\n",
      stderr: "",
    });
    expect(taskFile(repo, "abc-123-fix-the-flaky-upload-test")).toBe(issueTask());

    const [request] = api.sent;
    expect(request?.url).toBe("https://api.linear.app/graphql");
    expect(request?.init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "lin_api_test" },
    });
    const body = JSON.parse(String(request?.init.body));
    expect(body.variables).toEqual({ id: "ABC-123", after: null });
    expect(body.query).toContain("issue(id: $id) { identifier title description url");
  });

  test("takes a Linear link and --name, and says when the ticket has no description", async () => {
    using repo = tempRepo();
    using api = linear(() =>
      Response.json({
        data: { issue: { ...ISSUE, identifier: "ABC-42", description: null, comments: noComments } },
      }),
    );

    const created = await keylight(
      "task",
      "start",
      "https://linear.app/acme/issue/abc-42/some-title",
      "--name",
      "mine",
      "--no-run",
    );
    expect(created.stdout).toBe("Created task mine (design workflow).\n");
    expect(JSON.parse(String(api.sent[0]?.init.body)).variables).toEqual({ id: "ABC-42", after: null });
    expect(taskFile(repo, "mine")).toEndWith(
      "\n# ABC-42: Fix the flaky upload test!\n\n" +
        `Ticket: [ABC-42](${ISSUE.url})\n\n(The ticket has no description.)\n`,
    );
  });

  test("a long title makes a task name of at most six words and 48 characters", async () => {
    using repo = tempRepo();
    using _api = linear(() =>
      Response.json({
        data: { issue: { ...ISSUE, title: "Internationalization, localization: configuration for every page" } },
      }),
    );
    expect((await keylight("task", "start", "ABC-123", "--no-run")).stdout).toBe(
      "Created task abc-123-internationalization-localization-configuration (design workflow).\n",
    );
    expect(taskFile(repo, "abc-123-internationalization-localization-configuration")).toContain("\nticket: ABC-123\n");
  });

  test("reads every page of comments", async () => {
    using repo = tempRepo();
    const pages = [
      { nodes: [ISSUE.comments.nodes[0]], pageInfo: { hasNextPage: true, endCursor: "p1" } },
      { nodes: [ISSUE.comments.nodes[1]], pageInfo: { hasNextPage: false, endCursor: "p2" } },
    ];
    using api = linear(() => Response.json({ data: { issue: { ...ISSUE, comments: pages.shift() } } }));
    expect((await keylight("task", "start", "ABC-123", "--no-run")).code).toBe(0);
    expect(api.sent.map(({ init }) => JSON.parse(String(init.body)).variables)).toEqual([
      { id: "ABC-123", after: null },
      { id: "ABC-123", after: "p1" },
    ]);
    expect(taskFile(repo, "abc-123-fix-the-flaky-upload-test")).toBe(issueTask());
  });

  test("a ticket a connector says Linear has no record of stops there, past an API key that cannot see it", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({ naming: [{ replay: recorded("claude-missing") }, { replay: recorded("claude-missing") }] });
    {
      using _api = linear(() =>
        Response.json({ data: null, errors: [{ message: "Entity not found: Issue" }] }, { status: 400 }),
      );
      expect(await keylight("task", "start", "ABC-123", "--no-run")).toEqual({
        code: 1,
        stdout: "",
        stderr: "keylight: Linear has no ABC-123\n",
      });
    }
    using _api = linear(() => Response.json({}), undefined);
    expect((await keylight("task", "seed", "ABC-123")).stderr).toBe("keylight: Linear has no ABC-123\n");
    expect(harness.launches().map(({ program }) => program)).toEqual(["claude", "claude"]);
  });
});

describe.serial("a ticket without LINEAR_API_KEY", () => {
  test("is read through the Claude Code connector, keylight reading the tool results themselves", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({}), undefined);
    harness.plan({ naming: [{ replay: recorded("claude-ticket") }] });

    expect((await keylight("task", "start", "ABC-123", "--no-run")).stdout).toBe(
      "Created task abc-123-fix-the-flaky-upload-test (design workflow).\n",
    );
    expect(taskFile(repo, "abc-123-fix-the-flaky-upload-test")).toBe(issueTask());
    const [launch] = harness.launches();
    expect(launch?.program).toBe("claude");
    expect(launch?.argv.slice(2)).toEqual(linearCommand("claude", "").argv.slice(3));
    expect(launch?.argv[1]).toContain('Call get_issue with id "ABC-123"');
  });

  test("inside Codex, Codex's connector is tried first", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({}), undefined);
    using _codex = scopedEnv({ CODEX_THREAD_ID: "thread-1" });
    harness.plan({ naming: [{ replay: recorded("codex-ticket") }] });

    expect((await keylight("task", "start", "ABC-123", "--name", "mine", "--no-run")).code).toBe(0);
    expect(taskFile(repo, "mine")).toBe(issueTask("mine"));
    expect(harness.launches().map(({ program, argv }) => [program, argv[0]])).toEqual([["codex", "exec"]]);
  });

  test("a result cut short passes to the next route, and is never seeded", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({}), undefined);
    harness.plan({ naming: [{ replay: recorded("claude-truncated") }, { replay: recorded("codex-ticket") }] });

    expect((await keylight("task", "start", "ABC-123", "--no-run")).code).toBe(0);
    expect(taskFile(repo, "abc-123-fix-the-flaky-upload-test")).toBe(issueTask());
    expect(harness.launches().map(({ program }) => program)).toEqual(["claude", "codex"]);
  });

  test("when every route fails, gives each route's reason and a way on", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({ errors: [{ message: "Authentication required" }] }, { status: 401 }));
    harness.plan({
      naming: [{ replay: recorded("claude-no-connector") }, { replay: recorded("codex-unfinished-comments") }],
    });

    expect(await keylight("task", "start", "ABC-123", "--no-run")).toEqual({
      code: 1,
      stdout: "",
      stderr: [
        "keylight: ABC-123: no way to read it from Linear.",
        "  API: Authentication required",
        "  Claude Code: no Linear connector (expected mcp__plugin_linear_linear__get_issue)",
        "  Codex: the session did not read every comment",
        'Next:  keylight task start "what to build"',
        "",
      ].join("\n"),
    });
    harness.plan({ naming: [{ replay: recorded("claude-truncated") }, { exit: 1 }] });
    const failed = (await keylight("task", "seed", "ABC-123")).stderr;
    expect(failed).toContain(
      "  Claude Code: its get_issue result was cut short or unreadable: Error: result (19,024 characters across 1 line) exceeds maximum allowed tokens.",
    );
    expect(failed).toContain("  Codex: the session exited with status 1\n");

    harness.plan({ naming: [{ replay: recorded("claude-truncated") }, { stdout: "" }] });
    expect((await keylight("task", "seed", "ABC-123")).stderr).toContain(
      "  Codex: the session called no Linear tool (expected mcp_servers.linear)\n",
    );
  });

  test("takes only the results of calls that asked for the ticket", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({}), undefined);
    using _codex = scopedEnv({ CODEX_THREAD_ID: "thread-1" });
    const ticket = readFileSync(recorded("codex-ticket"), "utf8");
    const otherIssue = ticket.replaceAll('"arguments": {"id": "ABC-123"}', '"arguments": {"id": "ABC-999"}');
    const missingOther = readFileSync(recorded("codex-missing"), "utf8").replaceAll('"ABC-123"', '"ABC-124"');
    harness.plan({ naming: [{ stdout: `${ticket}${missingOther}` }] });

    expect(await keylight("task", "seed", "ABC-123")).toMatchObject({
      code: 0,
      stdout: `${issueBlock()}\n${issueTask()}`,
    });
    harness.plan({ naming: [{ stdout: otherIssue }, { exit: 1 }] });
    expect((await keylight("task", "seed", "ABC-123")).stderr).toContain("  Codex: the session read no ticket\n");
  });

  test("follows one chain of comment pages, each asked for with the cursor the page before gave", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({}), undefined);
    using _codex = scopedEnv({ CODEX_THREAD_ID: "thread-1" });
    const first = { comments: [comment("First.", "2026-01-01T09:00:00Z")], hasNextPage: true, cursor: "p1" };
    const last = { comments: [comment("Last.", "2026-03-03T09:00:00Z")], hasNextPage: false, cursor: "p2" };
    const stray = { comments: [comment("Stray.", "2026-02-02T09:00:00Z")], hasNextPage: false, cursor: "p9" };

    harness.plan({
      naming: [
        { stdout: codexComments([{ page: first }, { cursor: "p1", page: last }, { cursor: "p8", page: stray }]) },
      ],
    });
    const seeded = (await keylight("task", "seed", "ABC-123")).stdout;
    expect(seeded).toContain("First.\n\n**Ada, 2026-03-03**\n\nLast.\n");
    expect(seeded).not.toContain("Stray.");

    harness.plan({ naming: [{ stdout: codexComments([{ page: first }, { cursor: "p8", page: last }]) }, { exit: 1 }] });
    expect((await keylight("task", "seed", "ABC-123")).stderr).toContain(
      "  Codex: the session did not read every comment\n",
    );
  });

  test("the API's partial answers and an unstartable harness pass to the next route", async () => {
    using repo = tempRepo();
    writeFileSync(join(repo.outside, "claude"), "#!/nonexistent/interpreter\n");
    chmodSync(join(repo.outside, "claude"), 0o755);
    using _env = scopedEnv({ PATH: repo.outside });
    {
      using _api = linear(() =>
        Response.json({
          data: { issue: { ...ISSUE, description: null } },
          errors: [{ message: "Cannot read description" }],
        }),
      );
      const failed = (await keylight("task", "seed", "ABC-123")).stderr;
      expect(failed).toContain("  API: Cannot read description\n");
      expect(failed).toMatch(/\n {2}Claude Code: could not start: .+\n {2}Codex: not installed\n/);
    }
    using _api = linear(() =>
      Response.json({
        data: {
          issue: { ...ISSUE, comments: { ...ISSUE.comments, pageInfo: { hasNextPage: true, endCursor: null } } },
        },
      }),
    );
    expect((await keylight("task", "seed", "ABC-123")).stderr).toContain(
      "  API: Linear gave no cursor for the next page of comments\n",
    );
  });

  test("names a harness that is not installed, and a network failure", async () => {
    using repo = tempRepo();
    using _api = linear(() => {
      throw new Error("Unable to connect");
    });
    using _env = scopedEnv({ PATH: repo.outside });
    expect((await keylight("task", "start", "ABC-123", "--no-run")).stderr).toBe(
      [
        "keylight: ABC-123: no way to read it from Linear.",
        "  API: Unable to connect",
        "  Claude Code: not installed",
        "  Codex: not installed",
        'Next:  keylight task start "what to build"',
        "",
      ].join("\n"),
    );
  });
});

describe.serial("keylight task seed", () => {
  test("prints the settings block and task.md a ticket would start, and creates nothing", async () => {
    using repo = tempRepo();
    using _api = linear(() => Response.json({ data: { issue: ISSUE } }));
    expect(await keylight("task", "seed", "ABC-123")).toEqual({
      code: 0,
      stdout: `${issueBlock()}\n${issueTask()}`,
      stderr: "",
    });
    expect(existsSync(repo.folder("abc-123-fix-the-flaky-upload-test"))).toBe(false);
  });

  test("names itself when given nothing, and says when it cannot name the task", async () => {
    using repo = tempRepo();
    expect((await keylight("task", "seed", "  ")).stderr).toBe(
      "keylight: keylight task seed needs a ticket or a description.\nNext:  keylight task seed --help\n",
    );
    using _env = scopedEnv({ PATH: repo.outside });
    expect(await keylight("task", "seed", "修复上传超时")).toEqual({
      code: 1,
      stdout: "",
      stderr: 'keylight: "" is not a valid task name: use lowercase letters, digits and dashes\n',
    });
  });

  test("never asks for a name for a description", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({ naming: [{ stdout: '{"slug": "tidy-readme"}' }] });
    using terminal = atTerminal([]);
    expect((await keylight("task", "seed", "Tidy the README")).stdout).toStartWith(
      "task      tidy-readme\nabout     Tidy the README\n",
    );
    expect(terminal.questions).toEqual([]);
  });

  test("previews with --name, --workflow and --profile the task a start with the same flags creates", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    const flags = ["--name", "tidy-readme", "--workflow", "direct", "--profile", "codex"];
    const preview = await keylight("task", "seed", "Tidy the README", ...flags);
    const block = [
      "task      tidy-readme",
      "about     Tidy the README",
      "workflow  direct",
      "profile   codex",
      "",
      "grill                gpt-6.3-astra · high",
      "worktree             code",
      "implement-decisions  gpt-6.2-sol · high",
      "  ├ reviewer         opus · high",
      "  └ remediator       gpt-6.2-sol · high",
      "pr                   gpt-6.2-sol · high",
      "",
    ].join("\n");
    expect(preview.stdout).toStartWith(block);
    expect(harness.launches()).toEqual([]);
    expect(existsSync(repo.folder("tidy-readme"))).toBe(false);

    expect((await keylight("task", "start", "Tidy the README", ...flags, "--no-run")).code).toBe(0);
    expect(preview.stdout).toBe(`${block}\n${taskFile(repo, "tidy-readme")}`);
    expect((await keylight("task", "settings", "--task", "tidy-readme")).stdout).toBe(block);
  });

  test("refuses an explicit or proposed name with a task record just as start does", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({ naming: [{ stdout: '{"slug": "taken"}' }] });
    const args = ["New description", "--name", "taken"];
    expect((await keylight("task", "start", "Original", "--name", "taken", "--no-run")).code).toBe(0);

    const refusal = await keylight("task", "start", ...args, "--dry-run");
    expect(refusal.code).toBe(1);
    expect(await keylight("task", "seed", ...args)).toEqual(refusal);
    expect(await keylight("task", "seed", "New description")).toEqual(refusal);
  });

  test("previews the task.md a start keeps for a linked task with no record", async () => {
    using repo = tempRepo();
    expect((await keylight("task", "link", "demo")).code).toBe(0);
    const linked = taskFile(repo, "demo");
    const preview = await keylight("task", "seed", "New description", "--name", "demo");
    const block = (await keylight("task", "settings", "--task", "demo")).stdout;
    expect(block).toStartWith("task      demo\nabout     demo\n");
    expect(preview.stdout).toBe(`${block}\n${linked}`);

    expect((await keylight("task", "start", "New description", "--name", "demo", "--no-run")).code).toBe(0);
    expect(taskFile(repo, "demo")).toBe(linked);
    expect((await keylight("task", "settings", "--task", "demo")).stdout).toBe(block);
  });

  test("a description's title is cut to the width, and the defaults are those a start takes", async () => {
    using _repo = tempRepo();
    const title = "Make the upload retries configurable from the command line";
    const seeded = await keylight("task", "seed", `${title}\n\nThree today.`, "--name", "retries");
    expect(seeded.stdout).toStartWith(
      [
        "task      retries",
        "about     Make the upload retries configurab…",
        "workflow  design",
        "profile   claude",
        "",
        ...DESIGN_UNDER_CLAUDE,
        "",
        "---",
        "",
      ].join("\n"),
    );
    expect(seeded.stdout).toContain(`\n# ${title}\n`);
  });

  test("refuses an unknown workflow or profile and an invalid name before seeding", async () => {
    using _repo = tempRepo();
    using harness = fakeHarness();
    using _api = linear(() => Response.json({ data: { issue: ISSUE } }));
    expect(await keylight("task", "seed", "ABC-123", "--workflow", "nope")).toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining('no workflow named "nope"'),
    });
    expect((await keylight("task", "seed", "ABC-123", "--profile", "nope")).stderr).toContain(
      'no profile named "nope"',
    );
    expect((await keylight("task", "seed", "Tidy the README", "--name", "Not A Name")).stderr).toBe(
      'keylight: "Not A Name" is not a valid task name: use lowercase letters, digits and dashes\n',
    );
    expect(harness.launches()).toEqual([]);
  });
});

describe.serial("keylight task start from a description", () => {
  test("asks Claude for a task name, and takes the title from the first line", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({
      naming: [{ stdout: 'Here you go: {"slug": "Low Threshold Flag"}\n' }],
    });
    const description = "Let low take a threshold\n\nIt is fixed at five today.";

    expect((await keylight("task", "start", description, "--no-run")).stdout).toBe(
      "Created task low-threshold-flag (design workflow).\n",
    );
    expect(taskFile(repo, "low-threshold-flag")).toEndWith(`\n# Let low take a threshold\n\n${description}\n`);
    const [launch] = harness.launches();
    expect(launch?.program).toBe("claude");
    expect(launch?.argv).toEqual([
      "-p",
      "Name this piece of software work. Reply with one line of JSON and nothing else: " +
        `{"slug": "<2 to 5 lowercase words joined by dashes>"}\n\n${description}`,
      "--model",
      "haiku",
    ]);
  });

  test("falls back to the description's first words when the reply is unusable or the call fails", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({
      naming: [{ stdout: "I cannot help with that.\n" }, { stdout: '{"slug": "--"}' }, { exit: 1 }],
    });

    const cases = [
      ["Make the upload retries configurable", "make-the-upload-retries-configurable"],
      ["Show a progress bar during uploads", "show-a-progress-bar-during-uploads"],
      ["Log every retry with its delay and the reason for it\n\nMore detail.", "log-every-retry-with-its-delay"],
    ] as const;
    for (const [description, task] of cases) {
      expect((await keylight("task", "start", description, "--no-run")).stdout).toBe(
        `Created task ${task} (design workflow).\n`,
      );
      expect(taskFile(repo, task)).toEndWith(`\n# ${description.split("\n")[0]}\n\n${description}\n`);
    }
    expect(harness.launches()).toHaveLength(3);
  });

  test("falls back when there is no claude to ask", async () => {
    using repo = tempRepo();
    using _env = scopedEnv({ PATH: repo.outside });
    expect((await keylight("task", "start", "Tidy the README", "--no-run")).stdout).toBe(
      "Created task tidy-the-readme (design workflow).\n",
    );
  });

  test("at a terminal, offers the proposed name and takes another", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    harness.plan({
      naming: [{ stdout: '{"slug": "tidy-readme"}' }, { stdout: '{"slug": "tidy-readme"}' }],
    });
    using terminal = atTerminal(["", "readme-pass"]);

    expect((await keylight("task", "start", "Tidy the README", "--no-run")).stdout).toBe(
      "Created task tidy-readme (design workflow).\n",
    );
    expect((await keylight("task", "start", "Tidy the README again", "--no-run")).stdout).toBe(
      "Created task readme-pass (design workflow).\n",
    );
    expect(terminal.questions).toEqual(["Task name?", "Task name?"]);
    expect(taskFile(repo, "readme-pass")).toContain("\n# Tidy the README again\n");
  });
});
