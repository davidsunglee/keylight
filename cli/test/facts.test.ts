// `keylight task status`: the task's facts as YAML, read back with the parser
// the settings use and asserted on by field.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { done, readRecord, statusFacts, writeRecord, writeWorkflows } from "./run-support";
import { fakeRex, tempRepo } from "./support";

const DESIGN = ["research-questions", "research", "tdd", "structure-outline", "worktree", "implement-outline", "pr"];

describe.serial("keylight task status", () => {
  test("before and after a workflow starts", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    expect(await statusFacts()).toEqual({
      task: "demo",
      started: false,
      next: ["keylight task run [--workflow NAME]"],
    });

    writeFileSync(join(repo.folder("demo"), "01-research-questions-demo.md"), "");
    writeRecord(repo, done("research-questions"));
    expect(await statusFacts()).toEqual({
      task: "demo",
      workflow: "design",
      profile: "claude",
      folder: "../artifacts/demo-repo/demo",
      needs: "Stopped before research.",
      steps: [
        { step: "research-questions", status: "done", document: "01-research-questions-demo.md" },
        {
          step: "research",
          status: "not started",
          launch: "claude · opus · high · headless · sub-agents sonnet · high",
        },
        { step: "tdd", status: "not started", launch: "claude · fable · high · interactive" },
        { step: "structure-outline", status: "not started", launch: "codex · gpt-6.2-sol · high · interactive" },
        { step: "worktree", status: "not started", launch: "code" },
        { step: "implement-outline", status: "not started", launch: "claude · opus · high · interactive" },
        { step: "pr", status: "not started", launch: "claude · opus · high · headless" },
      ],
      next: ["keylight step open"],
    });
  });

  test("shows each step's document, phase progress and settings, and the worktree", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(
      repo,
      "profiles:\n  claude:\n    harness-defaults:\n      claude: { model: opus, subagents: { effort: low } }\n",
    );
    const folder = repo.folder("demo");
    writeFileSync(join(folder, "03-decisions-demo.md"), "## ✅ Phase 1: a\n## Phase 2: b\n");
    writeRecord(
      repo,
      { grill: {}, worktree: {}, "implement-decisions": { status: "open" } },
      { workflow: "direct", taskWorktree: { path: repo.outside } },
    );

    const facts = await statusFacts();
    expect(facts.worktree).toEqual({ path: repo.outside });
    expect(facts.needs).toBe("implement-decisions is open, and no runner is running it.");
    expect(facts.steps).toEqual([
      { step: "grill", status: "done", document: "03-decisions-demo.md" },
      { step: "worktree", status: "done" },
      { step: "implement-decisions", status: "open", document: "03-decisions-demo.md", phases: "1 of 2 done" },
      { step: "review", status: "not started", launch: "claude · opus · high · headless · sub-agents low" },
      { step: "pr", status: "not started", launch: "claude · opus · high · headless · sub-agents low" },
    ]);
  });

  test("a started or finished step shows its document even when its launch settings are no longer valid", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeWorkflows(repo, "profiles:\n  claude:\n    harness: gemini\n");
    writeFileSync(join(repo.folder("demo"), "03-decisions-demo.md"), "## ✅ Phase 1: a\n");
    writeRecord(
      repo,
      { ...done("grill", "worktree", "implement-decisions", "review"), pr: { status: "open" } },
      {
        workflow: "direct",
      },
    );

    const facts = await statusFacts();
    expect(facts.steps.at(2)).toEqual({
      step: "implement-decisions",
      status: "done",
      document: "03-decisions-demo.md",
      phases: "1 of 1 done",
    });
    expect(facts.steps.at(-1)).toEqual({ step: "pr", status: "open" });
    expect(facts.problems).toBeUndefined();
  });

  test("marks the worktree removed, and names the command while a step still needs it", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const removed = join(repo.home, "removed");
    const beforePr = done(...DESIGN.slice(0, -1));
    writeRecord(repo, beforePr, { taskWorktree: { path: removed } });
    const pending = await statusFacts();
    expect(pending.worktree).toEqual({ path: removed, removed: true });
    expect(pending.next).toEqual(["keylight step open", "keylight task worktree"]);

    writeRecord(repo, done(...DESIGN), { taskWorktree: { path: removed } });
    const finished = await statusFacts();
    expect(finished.worktree).toEqual({ path: removed, removed: true });
    expect(finished.needs).toBe("demo: the design workflow is finished.");
    expect(finished.next).toBeUndefined();
  });

  test("leaves out the launch of steps that cannot launch, and names each problem and the fix once", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, done("research-questions"), { profile: "old" });
    const gone = await statusFacts();
    expect(gone.steps.slice(1, 3)).toEqual([
      { step: "research", status: "not started" },
      { step: "tdd", status: "not started" },
    ]);
    expect(gone.problems).toEqual(['no profile named "old". Known: claude, codex']);
    expect(gone.next).toEqual(["keylight step open", "keylight task run --profile claude"]);

    writeWorkflows(repo, "profiles:\n  claude:\n    steps:\n      review: { harness: gemini }\n");
    writeRecord(repo, done("grill", "worktree", "implement-decisions"), { workflow: "direct" });
    const wrong = await statusFacts();
    expect(wrong.steps.slice(3)).toEqual([
      { step: "review", status: "not started" },
      { step: "pr", status: "not started", launch: "claude · opus · high · headless" },
    ]);
    expect(wrong.problems).toEqual(['profile "claude", step "review": harness must be claude or codex, not "gemini"']);
    expect(wrong.next).toEqual(["keylight step open"]);

    writeWorkflows(
      repo,
      'profiles:\n  claude:\n    steps:\n      pr: { harness: codex, args: ["--sandbox=read-only"] }\n',
    );
    const conflict = await statusFacts();
    expect(conflict.needs).toBe("Stopped before review.");
    expect(conflict.steps.slice(3)).toEqual([
      { step: "review", status: "not started", launch: "claude · opus · high · headless" },
      { step: "pr", status: "not started" },
    ]);
    expect(conflict.problems).toEqual([
      expect.stringContaining(
        'Codex argument "--sandbox=read-only" conflicts with keylight\'s permission settings for "pr"',
      ),
    ]);
  });

  test("names the supervisor and the open step's pane, with whether each is alive, and the step's state", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    const supervisor = rex.standIn();
    writeRecord(repo, { "research-questions": {}, research: { status: "open" } });
    const record = readRecord(repo);
    record.recordSupervisor(supervisor, () => null);
    record.takeRunner("block:gone", () => null);
    record.recordState("research", { is: "problem", problem: "the session exited with status 3" });

    const facts = await statusFacts();
    expect(facts.supervisor).toEqual({ id: supervisor, alive: true });
    expect(facts.steps[1]).toEqual({
      step: "research",
      status: "open",
      state: "problem",
      problem: "the session exited with status 3",
      pane: { id: "block:gone", alive: false },
    });
    expect(facts.needs).toBe("research stopped at a problem: the session exited with status 3.");
    expect(facts.next).toEqual(["keylight step open --task demo"]);

    rex.down(true);
    const unreachable = await statusFacts();
    expect(unreachable.supervisor).toEqual({ id: supervisor });
    expect(unreachable.steps[1].pane).toEqual({ id: "block:gone" });
    expect(unreachable.needs).toStartWith(`unknown: rex could not say whether pane `);
    expect(unreachable.next).toBeUndefined();

    record.recordStop("research could not start: the task worktree is missing");
    expect((await statusFacts()).stopped).toBe("research could not start: the task worktree is missing");
  });

  test("gives the runner's pane only to the first step not done", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using rex = fakeRex(repo.home);
    writeRecord(repo, { "research-questions": {}, research: { status: "open" }, tdd: { status: "open" } });
    const runner = rex.standIn();
    readRecord(repo).takeRunner(runner, () => null);

    const facts = await statusFacts();
    expect(facts.steps[1].pane).toEqual({ id: runner, alive: true });
    expect(facts.steps[2]).toEqual({ step: "tdd", status: "open" });
  });
});
