import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { PING_PATH } from "../../viewer/server";
import { freePort } from "../../viewer/test/support";
import { banners, done, readRecord, stepRecords, writeRecord } from "./run-support";
import { atTerminal, fakeHarness, git, keylight, scopedEnv, standInViewer, type TempRepo, tempRepo } from "./support";

const today = () => new Date().toISOString().slice(0, 10);
const DESIGN_STEPS = [
  "research-questions",
  "research",
  "tdd",
  "structure-outline",
  "worktree",
  "implement-outline",
  "pr",
];

describe.serial("start", () => {
  test("start --no-run creates the task, its summary and its state", async () => {
    using repo = tempRepo();
    const folder = repo.folder("flaky");
    expect(await keylight("task", "start", "Fix the flaky test", "--name", "flaky", "--no-run")).toEqual({
      code: 0,
      stdout: "Created task flaky (design workflow).\n",
      stderr: "",
    });
    expect(readFileSync(join(folder, "task.md"), "utf8")).toBe(
      `---\ntask: flaky\nrepo: demo-repo\ncreated: ${today()}\n---\n\n# Fix the flaky test\n\nFix the flaky test\n`,
    );
    const record = readRecord(repo, "flaky");
    expect([record.workflow, record.profile, record.checkout]).toEqual(["design", "claude", repo.checkout]);
    expect(stepRecords(repo, "flaky")).toEqual({});
    expect(existsSync(join(repo.checkout, ".artifacts/tasks/flaky/task.md"))).toBe(true);
  });

  test("start in a subdirectory uses the checkout's defaults unless the task names its own", async () => {
    using repo = tempRepo();
    const sub = join(repo.checkout, "src");
    for (const dir of [repo.checkout, sub]) mkdirSync(join(dir, ".keylight"), { recursive: true });
    writeFileSync(join(repo.configDir, "config.yaml"), "defaults: { workflow: product, profile: claude }");
    const project = join(repo.checkout, ".keylight", "config.yaml");
    writeFileSync(project, "defaults: { workflow: research, profile: codex }");
    writeFileSync(join(sub, ".keylight", "config.yaml"), "defaults: { profile: ignored }");
    process.chdir(sub);
    const start = (name: string, ...args: string[]) =>
      keylight("task", "start", "Plan", "--name", name, "--no-run", ...args);
    expect((await start("one")).code).toBe(0);
    expect(readRecord(repo, "one")).toMatchObject({ workflow: "research", profile: "codex" });
    expect((await start("two", "--workflow", "direct", "--profile", "claude")).code).toBe(0);
    expect(readRecord(repo, "two")).toMatchObject({ workflow: "direct", profile: "claude" });
    writeFileSync(project, "defaults: { profile: claude }");
    const plan = await keylight("task", "run", "--task", "one", "--dry-run");
    expect(plan.stdout).toContain("research workflow · codex profile");
    const preview = await keylight("task", "run", "--task", "one", "--dry-run", "--profile", "claude");
    expect(preview.stdout).toContain("research workflow · claude profile");
    expect(readRecord(repo, "one").profile).toBe("codex");
  });

  test("start takes the workflow and profile flags and refuses a task that already has a workflow", async () => {
    using repo = tempRepo();
    writeFileSync(join(repo.configDir, "config.yaml"), "profiles:\n  fast:\n    harness: codex\n");
    const created = await keylight(
      "task",
      "start",
      "Plan",
      "--workflow",
      "direct",
      "--profile",
      "fast",
      "--name=plan",
      "--no-run",
    );
    expect(created.stdout).toBe("Created task plan (direct workflow).\n");
    const record = readRecord(repo, "plan");
    expect([record.workflow, record.profile]).toEqual(["direct", "fast"]);

    expect(await keylight("task", "start", "Again", "--name", "plan", "--no-run")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: task plan already exists.\nNext:  keylight task run --task plan\n",
    });
  });

  test("start refuses a missing description, an invalid name, an unknown workflow or profile and a ticket it cannot read", async () => {
    using repo = tempRepo();
    expect((await keylight("task", "start", "--no-run")).stderr).toBe(
      "keylight: keylight task start needs a ticket or a description.\nNext:  keylight task start --help\n",
    );
    expect((await keylight("task", "start", "Fix it", "--name", "Fix_It", "--no-run")).stderr).toBe(
      'keylight: "Fix_It" is not a valid task name: use lowercase letters, digits and dashes\n',
    );
    expect(await keylight("task", "start", "Fix it", "--name", "fix", "--workflow", "nope")).toEqual({
      code: 1,
      stdout: "",
      stderr: 'keylight: no workflow named "nope". Known: direct, design, product, research\n',
    });
    expect(await keylight("task", "start", "Fix it", "--name", "fix", "--profile", "nope")).toEqual({
      code: 1,
      stdout: "",
      stderr: 'keylight: no profile named "nope". Known: claude, codex\n',
    });
    expect(existsSync(repo.folder("fix"))).toBe(false);
    using _noHarness = scopedEnv({ PATH: repo.outside });
    const ticket = await keylight("task", "start", "ABC-123", "--no-run");
    expect(ticket.code).toBe(1);
    expect(ticket.stderr).toStartWith(
      "keylight: ABC-123: no way to read it from Linear.\n  API: LINEAR_API_KEY is not set\n",
    );
    expect(ticket.stderr).toEndWith('\nNext:  keylight task start "what to build"\n');
  });

  test("start --from begins the new task's workflow at that step", async () => {
    using _repo = tempRepo();
    const result = await keylight("task", "start", "Fix it", "--name", "example", "--from", "tdd", "--dry-run");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("▸ tdd");
    expect(result.stdout).not.toContain("research-questions");
  });

  test("start --dry-run creates nothing, and previews the steps a real start then runs", async () => {
    using repo = tempRepo();
    using harness = fakeHarness();
    const before = untouched(repo);
    const flags = ["--from", "research", "--until", "tdd"];
    const preview = await keylight(
      "task",
      "start",
      "Dry",
      "--name",
      "dry",
      "--dry-run",
      ...flags,
      "--note",
      "Be brief",
    );
    expect(preview.code).toBe(0);
    expect(preview.stderr).toBe("");
    expect(stepNames(preview.stdout)).toEqual(["research", "tdd"]);
    expect(preview.stdout).toContain(
      "▸ research  claude · opus · high · headless · subagents sonnet · high\n  note: Be brief\n",
    );
    expect(preview.stdout).not.toContain("Documents:");
    expect(untouched(repo)).toEqual(before);
    expect(harness.launches()).toEqual([]);

    expect((await keylight("task", "start", "Dry", "--name", "dry", "--no-run")).code).toBe(0);
    const run = await keylight("task", "run", "--task", "dry", "--dry-run", ...flags, "--note", "Be brief");
    expect(withoutSessionIds(preview.stdout)).toBe(
      `Would create task dry (design workflow).\n${withoutSessionIds(run.stdout)}`,
    );
  });

  test("start --dry-run --no-run still prints the preview", async () => {
    using repo = tempRepo();
    const before = untouched(repo);
    const result = await keylight("task", "start", "Dry", "--name", "dry", "--dry-run", "--no-run");
    expect(result.code).toBe(0);
    expect(result.stdout).toStartWith(
      "Would create task dry (design workflow).\ndry  design workflow · claude profile\n",
    );
    expect(stepNames(result.stdout)).toEqual(DESIGN_STEPS);
    expect(untouched(repo)).toEqual(before);
  });

  test("start --dry-run previews an existing destination without a record, and refuses one with a record or a stray link", async () => {
    using repo = tempRepo();
    expect((await keylight("task", "link", "dry")).code).toBe(0);
    const before = untouched(repo);
    const preview = await keylight("task", "start", "Dry", "--name", "dry", "--dry-run");
    expect(preview.code).toBe(0);
    expect(preview.stdout).toStartWith("Would create task dry (design workflow).\n");
    expect(untouched(repo)).toEqual(before);

    expect((await keylight("task", "start", "Taken", "--name", "taken", "--no-run")).code).toBe(0);
    expect(await keylight("task", "start", "Taken", "--name", "taken", "--dry-run")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: task taken already exists.\nNext:  keylight task run --task taken\n",
    });

    const stray = join(repo.checkout, ".artifacts/tasks/stray");
    symlinkSync(repo.outside, stray, "dir");
    const linked = await keylight("task", "start", "Stray", "--name", "stray", "--dry-run");
    expect(linked.code).toBe(1);
    expect(linked.stderr).toStartWith(`keylight: .artifacts/tasks/stray links to ${repo.outside}, not to `);
    expect(existsSync(repo.folder("stray"))).toBe(false);

    const moved = join(repo.checkout, ".artifacts/tasks/moved");
    symlinkSync(join(repo.outside, "gone"), moved, "dir");
    const refusal = {
      code: 1,
      stdout: "",
      stderr:
        "keylight: .artifacts/tasks/moved exists but points nowhere. Remove it, then run the command again.\n" +
        "Next:  rm .artifacts/tasks/moved\n",
    };
    expect(await keylight("task", "start", "Moved", "--name", "moved", "--dry-run")).toEqual(refusal);
    expect(existsSync(repo.folder("moved"))).toBe(false);
    expect(await keylight("task", "start", "Moved", "--name", "moved", "--no-run")).toEqual(refusal);
  });

  test("start keeps a dangling link to the destination it creates, in the preview and the real start", async () => {
    using repo = tempRepo();
    mkdirSync(join(repo.checkout, ".artifacts/tasks"), { recursive: true });
    symlinkSync(repo.folder("revived"), join(repo.checkout, ".artifacts/tasks/revived"), "dir");

    const preview = await keylight("task", "start", "Revived", "--name", "revived", "--dry-run");
    expect(preview.code).toBe(0);
    expect(preview.stdout).toStartWith("Would create task revived (design workflow).\n");
    expect(existsSync(repo.folder("revived"))).toBe(false);

    expect((await keylight("task", "start", "Revived", "--name", "revived", "--no-run")).code).toBe(0);
    expect(realpathSync(join(repo.checkout, ".artifacts/tasks/revived"))).toBe(repo.folder("revived"));
  });
});

/** What a task start may write: the artifact root, the checkout's task links and git's state, worktrees included. */
function untouched(repo: TempRepo) {
  const listing = (dir: string) =>
    existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).sort() : null;
  const exclude = join(repo.checkout, ".git/info/exclude");
  return {
    root: listing(repo.root),
    links: listing(join(repo.checkout, ".artifacts")),
    exclude: existsSync(exclude) ? readFileSync(exclude, "utf8") : null,
    worktrees: git(repo.checkout, "worktree", "list"),
    status: git(repo.checkout, "status", "--porcelain", "--ignored"),
  };
}

const stepNames = (stdout: string) => banners(stdout).map((line) => line.slice(2).split("  ")[0]);

const withoutSessionIds = (stdout: string) => stdout.replace(/--session-id [\w-]+/g, "--session-id <id>");

describe.serial("run", () => {
  test("--dry-run prints each step's session and writes nothing", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const result = await keylight("task", "run", "--dry-run");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const banners = result.stdout.split("\n").filter((line) => line.startsWith("▸ "));
    expect(banners.map((line) => line.split("  ")[0])).toEqual(DESIGN_STEPS.map((step) => `▸ ${step}`));
    expect(result.stdout).toContain(
      `  in ${repo.checkout}\n  CLAUDE_CODE_SUBAGENT_MODEL=sonnet CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 CLAUDE_CODE_SUBAGENT_EFFORT=high claude -p '/kl:create-research-questions`,
    );
    expect(result.stdout).not.toContain("Documents:");
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
  });

  test("--from and --until choose the steps, and must name steps of the workflow", async () => {
    using _repo = tempRepo({ tasks: ["demo"] });
    const ranged = await keylight("task", "run", "--dry-run", "--from", "tdd", "--until", "structure-outline");
    expect(ranged.stdout.split("\n").filter((line) => line.startsWith("▸ "))).toEqual([
      "▸ tdd  claude · fable · high · interactive",
      "▸ structure-outline  codex · gpt-6.2-sol · high · interactive",
    ]);
    expect(await keylight("task", "run", "--dry-run", "--from", "nope")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: "nope" is not a step of the design workflow (${DESIGN_STEPS.join(", ")})\n`,
    });
  });

  test("a finished workflow prints the documents link and says so", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeRecord(repo, done(...DESIGN_STEPS));
    expect(await keylight("task", "run")).toEqual({
      code: 0,
      stdout:
        `Documents: http://localhost:${repo.viewer.port}/view/demo-repo/demo\n` +
        "Every step of design is done for demo.\n",
      stderr: "",
    });
  });
});

describe.serial("gate and worktree", () => {
  test.each(["system-design", "risks", "naming", "file-layout", "program-design"])(
    "gate %s prints the text shipped with create-tdd, the repository's copy first",
    async (gate) => {
      using repo = tempRepo();
      const shipped = readFileSync(join(import.meta.dir, `../../plugin/skills/create-tdd/gate-${gate}.md`), "utf8");
      expect(await keylight("step", "gate", "tdd", gate)).toEqual({
        code: 0,
        stdout: `${shipped.trim()}\n`,
        stderr: "",
      });

      mkdirSync(join(repo.checkout, ".keylight/prompts"), { recursive: true });
      writeFileSync(join(repo.checkout, `.keylight/prompts/tdd.${gate}.md`), "Our own check.\n");
      {
        using _env = scopedEnv({ KEYLIGHT_STEP: "tdd" });
        expect((await keylight("step", "gate", gate)).stdout).toBe("Our own check.\n");
      }
    },
  );

  test("gate needs a step and a gate, and a gate that exists", async () => {
    using _repo = tempRepo();
    expect(await keylight("step", "gate", "system-design")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: keylight step gate needs a gate, and a step when KEYLIGHT_STEP is not set.\n" +
        "Next:  keylight step gate --help\n",
    });
    expect((await keylight("step", "gate", "tdd", "nope")).stderr).toBe(
      'keylight: no prompt for gate "nope" of step "tdd"\n',
    );
  });

  test("worktree creates the task's checkout, links the task into it and records it", async () => {
    using repo = tempRepo();
    await keylight("task", "start", "Work", "--name", "work", "--no-run");
    mkdirSync(join(repo.checkout, ".keylight"));
    const template = join(repo.outside, "workspaces/{{ TASKSLUG }}/{{ REPOBASENAME }}");
    writeFileSync(join(repo.checkout, ".keylight/workspace.json"), JSON.stringify({ pathTemplate: template }));
    const path = join(repo.outside, "workspaces/work/demo-repo");
    const base = git(repo.checkout, "rev-parse", "HEAD");

    expect(await keylight("task", "worktree")).toEqual({
      code: 0,
      stdout: `created ${path} on branch work\nworktree  ${path}\nbase      ${base}\n`,
      stderr: "",
    });
    expect(git(path, "branch", "--show-current")).toBe("work");
    expect(existsSync(join(path, ".artifacts/tasks/work/task.md"))).toBe(true);
    const record = readRecord(repo, "work");
    expect(record.taskWorktree).toEqual({ path, baseCommit: base });
    expect(record.step("worktree")?.status).toBe("done");

    expect((await keylight("task", "worktree")).stdout).toStartWith(`reusing ${path}\n`);
  });

  test("worktree quotes the link it asks to remove when the checkout's path has a space", async () => {
    using repo = tempRepo();
    await keylight("task", "start", "Work", "--name", "work", "--no-run");
    mkdirSync(join(repo.checkout, ".keylight"));
    const template = join(repo.outside, "Work Trees/{{ TASKSLUG }}/{{ REPOBASENAME }}");
    writeFileSync(join(repo.checkout, ".keylight/workspace.json"), JSON.stringify({ pathTemplate: template }));
    await keylight("task", "worktree");
    const link = join(repo.outside, "Work Trees/work/demo-repo/.artifacts/tasks/work");
    rmSync(link);
    symlinkSync(join(repo.outside, "moved"), link);

    expect((await keylight("task", "worktree")).stderr).toEndWith(`Next:  rm '${relative(process.cwd(), link)}'\n`);
  });
});

describe.serial("the viewer commands", () => {
  test("url prints the root's link, or a file's through the task link", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const base = `http://localhost:${repo.viewer.port}`;
    expect(await keylight("viewer", "url")).toEqual({ code: 0, stdout: `${base}/\n`, stderr: "" });
    writeFileSync(join(repo.folder("demo"), "notes #1.md"), "");
    expect((await keylight("viewer", "url", ".artifacts/tasks/demo/notes #1.md")).stdout).toBe(
      `${base}/view/demo-repo/demo/notes%20%231.md\n`,
    );
    expect((await keylight("viewer", "url", repo.root)).stdout).toBe(`${base}/\n`);
    expect((await keylight("viewer", "open", "--no-open", ".artifacts/tasks/demo")).stdout).toBe(
      `${base}/view/demo-repo/demo\n`,
    );
  });

  test("a public URL replaces the local address in printed links", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    expect(
      (await keylight("viewer", "url", "--public-url", "https://box.example.ts.net/", repo.folder("demo"))).stdout,
    ).toBe("https://box.example.ts.net/view/demo-repo/demo\n");
    using _env = scopedEnv({ KEYLIGHT_PUBLIC_URL: "https://env.example" });
    expect((await keylight("viewer", "url")).stdout).toBe("https://env.example/\n");
  });

  test("a missing file or one outside the root is refused", async () => {
    using repo = tempRepo();
    expect(await keylight("viewer", "url", "missing.md")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: no such file: missing.md\n",
    });
    writeFileSync(join(repo.outside, "x.md"), "");
    expect((await keylight("viewer", "open", "--no-open", join(repo.outside, "x.md"))).stderr).toBe(
      `keylight: ${join(repo.outside, "x.md")} is not under the artifact root ${repo.root}. ` +
        "Pass --root to view another directory.\n",
    );
  });

  test("serve listens over the root until SIGTERM stops it and exits", async () => {
    using repo = tempRepo();
    const port = String(await freePort());
    const before = new Set(process.listeners("SIGTERM"));
    const served = await keylight("viewer", "serve", "--port", port, "--public-url", "https://box.example");
    const added = process.listeners("SIGTERM").filter((listener) => !before.has(listener));
    const exit = process.exit;
    const exits: unknown[] = [];
    Object.assign(process, { exit: (code?: number) => exits.push(code) });
    try {
      expect(served).toEqual({
        code: 0,
        stdout: `keylight viewer: http://localhost:${port}  (root: ${repo.root})\npublic links: https://box.example\n`,
        stderr: "",
      });
      const ping = await (await fetch(`http://127.0.0.1:${port}${PING_PATH}`)).json();
      expect(ping).toMatchObject({ app: "keylight-viewer", root: repo.root, pid: process.pid });
      expect(added).toHaveLength(1);
      added[0]!("SIGTERM");
      expect(exits).toEqual([0]);
    } finally {
      // A failed check leaves the viewer listening; its own handler stops it.
      if (!exits.length) for (const listener of added) listener("SIGTERM");
      Object.assign(process, { exit });
      for (const listener of added) process.off("SIGTERM", listener);
    }
    await expect(fetch(`http://127.0.0.1:${port}${PING_PATH}`)).rejects.toThrow();
  });

  test("the default root is created under the home directory on first use", async () => {
    using repo = tempRepo();
    using _env = scopedEnv({ KEYLIGHT_ROOT: undefined });
    expect((await keylight("viewer", "url")).stdout).toBe(`http://localhost:${repo.viewer.port}/\n`);
    expect(existsSync(join(repo.home, "Artifacts"))).toBe(true);
  });

  test("a named root that does not exist is refused", async () => {
    using repo = tempRepo();
    const missing = join(repo.outside, "missing");
    const refused = { code: 1, stdout: "", stderr: `keylight: artifact root does not exist: ${missing}\n` };
    expect(await keylight("viewer", "url", "--root", missing)).toEqual(refused);
    expect(await keylight("viewer", "serve", "--root", missing)).toEqual(refused);
    using _env = scopedEnv({ KEYLIGHT_ROOT: missing });
    expect(await keylight("viewer", "open", "--no-open")).toEqual(refused);
    expect(existsSync(missing)).toBe(false);
  });

  test("a port serving another root fails view and still lets url print the link", async () => {
    using repo = tempRepo();
    using other = standInViewer(repo.outside);
    const port = String(other.port);
    expect(await keylight("viewer", "open", "--no-open", "--port", port)).toEqual({
      code: 1,
      stdout: "",
      stderr:
        `keylight: port ${port} already serves ${repo.outside}. Pass --port to use another port, or stop that viewer.\n` +
        "Next:  keylight viewer stop\n",
    });
    expect(await keylight("viewer", "url", "--port", port)).toEqual({
      code: 0,
      stdout: `http://localhost:${port}/\n`,
      stderr: "",
    });

    using _terminal = atTerminal();
    expect(await keylight("viewer", "url", "--port", port)).toEqual({
      code: 0,
      stdout: `http://localhost:${port}/\n`,
      stderr:
        `keylight: port ${port} already serves ${repo.outside}. Pass --port to use another port, or stop that viewer.\n` +
        "Next:  keylight viewer stop\n",
    });
  });

  test("stop ends the viewer on the port, or says none is running", async () => {
    using repo = tempRepo();
    expect(await keylight("viewer", "stop", "--port", String(await freePort()))).toEqual({
      code: 0,
      stdout: "No viewer is running.\n",
      stderr: "",
    });
    expect(await keylight("viewer", "stop")).toEqual({
      code: 0,
      stdout: `Stopped the viewer for ${repo.root}.\n`,
      stderr: "",
    });
    await repo.viewer.process.exited;
    expect(repo.viewer.process.signalCode).toBe("SIGTERM");
  });

  test("view starts a detached viewer over the root when none answers, and stop ends it", async () => {
    using repo = tempRepo();
    using _env = scopedEnv({ TMPDIR: repo.outside });
    const port = String(await freePort());
    try {
      expect(await keylight("viewer", "open", "--no-open", "--port", port)).toEqual({
        code: 0,
        stdout: `http://localhost:${port}/\n`,
        stderr: "",
      });
      const ping = await (await fetch(`http://127.0.0.1:${port}${PING_PATH}`)).json();
      expect(ping).toMatchObject({ app: "keylight-viewer", root: repo.root });
      expect(existsSync(join(repo.outside, `keylight-viewer-${port}.log`))).toBe(true);
    } finally {
      expect((await keylight("viewer", "stop", "--port", port)).stdout).toBe(`Stopped the viewer for ${repo.root}.\n`);
    }
  });
});
