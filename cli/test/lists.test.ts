// `keylight task list` and `keylight workflow list`: the facts the supervisor
// picks a task and a workflow by, as YAML read back and asserted on by field.

import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { done, writeRecord, writeWorkflows } from "./run-support";
import { keylight, tempRepo } from "./support";

const today = () => new Date().toISOString().slice(0, 10);

/** The command's output, which must succeed, read back as YAML. */
// biome-ignore lint/suspicious/noExplicitAny: parsed YAML, asserted on by field
async function facts(...argv: string[]): Promise<any> {
  const result = await keylight(...argv);
  if (result.code !== 0 || result.stderr) throw new Error(`keylight ${argv.join(" ")} failed: ${result.stderr}`);
  return Bun.YAML.parse(result.stdout);
}

describe.serial("keylight task list", () => {
  test("lists stored tasks newest first, with each one's ticket, title, link, workflow and step", async () => {
    // A description edited by hand may quote its ticket and end its lines with CRLF.
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(
      join(repo.folder("demo"), "task.md"),
      '---\r\ntask: demo\r\nticket: "ABC-12"\r\n---\r\n\r\n# ABC-12: Page by offset\r\n\r\nBody.\r\n',
    );
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeRecord(repo, done("research-questions"));
    mkdirSync(repo.folder("older"));
    writeFileSync(join(repo.folder("older"), "task.md"), "# A description\n");
    utimesSync(repo.folder("older"), new Date("2024-03-01T12:00:00Z"), new Date("2024-03-01T12:00:00Z"));
    mkdirSync(repo.folder(".hidden"));
    writeFileSync(join(repo.root, repo.name, "a-file"), "");

    expect(await facts("task", "list")).toEqual({
      repo: "demo-repo",
      tasks: [
        {
          task: "demo",
          title: "ABC-12: Page by offset",
          ticket: "ABC-12",
          linked: true,
          workflow: "design",
          step: "research",
          changed: today(),
        },
        { task: "older", title: "A description", started: false, changed: "2024-03-01" },
      ],
    });
  });

  test("says when a task has finished its workflow, or follows one the settings no longer define", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "workflows:\n  one: { description: One step., steps: [research] }\n");
    writeRecord(repo, done("research"), { workflow: "one" });
    expect((await facts("task", "list")).tasks).toEqual([
      { task: "demo", title: "demo", linked: true, workflow: "one", finished: true, changed: today() },
    ]);

    writeWorkflows(repo, "");
    expect((await facts("task", "list")).tasks).toEqual([
      {
        task: "demo",
        title: "demo",
        linked: true,
        workflow: "one",
        problem: 'no workflow named "one". Known: direct, design, product, research',
        changed: today(),
      },
    ]);
  });

  test("lists nothing when nothing is stored for the repository", async () => {
    using _repo = tempRepo();
    expect(await facts("task", "list")).toEqual({ repo: "demo-repo", tasks: [] });
  });
});

describe.serial("keylight workflow list", () => {
  test("lists each workflow with its description and steps, the user's beside the built-ins", async () => {
    using repo = tempRepo();
    writeWorkflows(repo, "workflows:\n  mine:\n    description: Just the design.\n    steps: [tdd]\n");
    const listed = await facts("workflow", "list");
    expect(listed.default).toBe("design");
    expect(listed.workflows.map(({ workflow }: { workflow: string }) => workflow)).toEqual([
      "direct",
      "design",
      "product",
      "research",
      "mine",
    ]);
    expect(listed.workflows[3]).toEqual({
      workflow: "research",
      description:
        "A question about the current system, or research to read before choosing a shape. Ends at the research document.",
      steps: ["research-questions", "research"],
    });
    expect(listed.workflows[4]).toEqual({ workflow: "mine", description: "Just the design.", steps: ["tdd"] });
  });

  test("for a task, lists the steps each workflow would still run", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeFileSync(join(repo.folder("demo"), "02-research-demo.md"), "");
    const remaining = async () =>
      Object.fromEntries(
        (await facts("workflow", "list", "--task", "demo")).workflows.map(
          ({ workflow, remaining }: { workflow: string; remaining: string[] }) => [workflow, remaining],
        ),
      );
    const after = ["tdd", "structure-outline", "worktree", "implement-outline", "pr"];
    const expected = {
      direct: ["grill", "worktree", "implement-decisions", "review", "pr"],
      design: after,
      product: ["prd", ...after],
      research: [],
    };
    expect(await remaining()).toEqual(expected);
    expect(await facts("workflow", "list", "--task", "demo")).toMatchObject({ task: "demo" });

    writeRecord(repo, done("research-questions", "research"), { workflow: "research" });
    expect(await facts("workflow", "list", "--task", "demo")).toMatchObject({ task: "demo", workflow: "research" });
    expect(await remaining()).toEqual(expected);
  });
});
