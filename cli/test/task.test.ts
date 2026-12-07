import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, keylight, scopedEnv, tempRepo } from "./support";

const today = () => new Date().toISOString().slice(0, 10);

describe.serial("keylight task", () => {
  test("show prints the linked task and its files, numbers in order and hidden files left out", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const folder = repo.folder("demo");
    for (const file of ["10-review-demo.md", "02-tdd-demo.md", "01-research-demo.md", ".keylight.json"]) {
      writeFileSync(join(folder, file), "");
    }
    mkdirSync(join(folder, "reviews"));

    const expected = [
      "task   demo",
      "link   .artifacts/tasks/demo",
      `folder ${folder}`,
      "files",
      "  01-research-demo.md",
      "  02-tdd-demo.md",
      "  10-review-demo.md",
      "  reviews/",
      "  task.md",
      "",
    ].join("\n");
    expect(await keylight("task", "show")).toEqual({ code: 0, stdout: expected, stderr: "" });
  });

  test("link creates the folder, its task.md and the link, and excludes the link from git once", async () => {
    using repo = tempRepo();
    const folder = repo.folder("demo");

    const created = await keylight("task", "link", "demo");
    expect(created).toEqual({
      code: 0,
      stdout: `Created task demo.\ntask   demo\nlink   .artifacts/tasks/demo\nfolder ${folder}\nfiles\n  task.md\n`,
      stderr: "",
    });
    expect(readFileSync(join(folder, "task.md"), "utf8")).toBe(
      `---\ntask: demo\nrepo: demo-repo\ncreated: ${today()}\n---\n\n# demo\n\n` +
        "[What this task is: a link to the ticket, or a few sentences describing the work.]\n",
    );
    expect(readlinkSync(join(repo.checkout, ".artifacts/tasks/demo"))).toBe(folder);

    writeFileSync(join(folder, "task.md"), "kept\n");
    const linked = await keylight("task", "link", "demo");
    expect(linked.stdout).toStartWith("Linked existing task demo.\n");
    expect(readFileSync(join(folder, "task.md"), "utf8")).toBe("kept\n");

    const exclude = readFileSync(join(repo.checkout, ".git/info/exclude"), "utf8");
    expect(exclude.split("\n").filter((line) => line === "/.artifacts/")).toHaveLength(1);
    expect(git(repo.checkout, "status", "--porcelain")).toBe("");
  });

  test("link links a task stored by another worktree of the same repository", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const other = join(repo.outside, "feature");
    git(repo.checkout, "worktree", "add", "-q", "-b", "feature", other);
    process.chdir(other);

    const linked = await keylight("task", "link", "demo");
    expect(linked.stdout).toStartWith("Linked existing task demo.\n");
    expect(realpathSync(join(other, ".artifacts/tasks/demo"))).toBe(repo.folder("demo"));
  });

  test("link refuses a missing or invalid name and a dangling link", async () => {
    using repo = tempRepo();
    expect(await keylight("task", "link")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: keylight task link needs a task name.\nNext:  keylight task link --help\n",
    });
    expect((await keylight("task", "link", "Bad_Name")).stderr).toBe(
      'keylight: "Bad_Name" is not a valid task name: use lowercase letters, digits and dashes\n',
    );

    mkdirSync(join(repo.checkout, ".artifacts/tasks"), { recursive: true });
    symlinkSync(join(repo.outside, "moved"), join(repo.checkout, ".artifacts/tasks/demo"));
    expect(await keylight("task", "link", "demo")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: .artifacts/tasks/demo exists but points nowhere. Remove it, then run the command again.\n" +
        "Next:  rm .artifacts/tasks/demo\n",
    });
  });

  test("link refuses a link into another artifact root and creates nothing under this one", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const other = join(repo.outside, "other-root");

    expect(await keylight("task", "link", "demo", "--root", other)).toEqual({
      code: 1,
      stdout: "",
      stderr:
        `keylight: .artifacts/tasks/demo links to ${repo.folder("demo")}, not to ${join(other, "demo-repo", "demo")} ` +
        "under this artifact root. Use the root it links into, or remove the link and run the command again.\n" +
        "Next:  rm .artifacts/tasks/demo\n",
    });
    expect(existsSync(other)).toBe(false);
  });

  test("next gives the path after the highest numbered document, relative to the caller", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    expect((await keylight("task", "next", "research", "retry")).stdout).toBe(
      ".artifacts/tasks/demo/01-research-retry.md\n",
    );

    writeFileSync(join(repo.folder("demo"), "01-research-retry.md"), "");
    writeFileSync(join(repo.folder("demo"), "09-review-prompt-x.md"), "");
    expect((await keylight("task", "next", "tdd", "retry")).stdout).toBe(".artifacts/tasks/demo/10-tdd-retry.md\n");

    mkdirSync(join(repo.checkout, "src"));
    process.chdir(join(repo.checkout, "src"));
    expect((await keylight("task", "next", "tdd", "retry")).stdout).toBe("../.artifacts/tasks/demo/10-tdd-retry.md\n");
  });

  test("next numbers a kind kept in its own folder within that folder, and creates the folder", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    writeFileSync(join(repo.folder("demo"), "04-structure-outline-x.md"), "");
    expect((await keylight("task", "next", "review-prompt", "phase-1")).stdout).toBe(
      ".artifacts/tasks/demo/reviews/01-review-prompt-phase-1.md\n",
    );
    expect(existsSync(join(repo.folder("demo"), "reviews"))).toBe(true);
    writeFileSync(join(repo.folder("demo"), "reviews", "01-review-prompt-phase-1.md"), "");
    expect((await keylight("task", "next", "review-prompt", "phase-2")).stdout).toBe(
      ".artifacts/tasks/demo/reviews/02-review-prompt-phase-2.md\n",
    );
    expect((await keylight("task", "next", "tdd", "retry")).stdout).toBe(".artifacts/tasks/demo/05-tdd-retry.md\n");
  });

  test("next refuses a missing or invalid kind or slug", async () => {
    using _repo = tempRepo({ tasks: ["demo"] });
    const usage =
      "keylight: keylight task next needs a kind and a slug in lowercase, such as tdd retry-policy.\n" +
      "Next:  keylight task next --help\n";
    expect(await keylight("task", "next", "tdd")).toEqual({ code: 1, stdout: "", stderr: usage });
    expect((await keylight("task", "next", "TDD", "retry")).stderr).toBe(usage);
  });

  test("with several tasks linked, show lists them, and one is chosen by --task or KEYLIGHT_TASK, the flag first", async () => {
    using repo = tempRepo({ tasks: ["alpha", "beta"] });
    expect(await keylight("task", "show")).toEqual({
      code: 0,
      stdout: [
        "several tasks are linked to this checkout; name one with --task <task>",
        "",
        "task   alpha",
        "link   .artifacts/tasks/alpha",
        `folder ${repo.folder("alpha")}`,
        "",
        "task   beta",
        "link   .artifacts/tasks/beta",
        `folder ${repo.folder("beta")}`,
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(await keylight("task", "next", "decisions", "x")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: several tasks are linked to this checkout:\n  alpha\n  beta\n" +
        "Next:  repeat the command with --task <task>\n",
    });
    expect((await keylight("task", "show", "--root", repo.outside)).stdout).toContain(
      `folder ${repo.folder("beta")}\n`,
    );
    expect((await keylight("task", "show", "--task", "beta")).stdout).toStartWith("task   beta\n");
    expect((await keylight("task", "show", "--task=beta")).stdout).toStartWith("task   beta\n");
    expect((await keylight("task", "next", "tdd", "x", "--task", "beta")).stdout).toBe(
      ".artifacts/tasks/beta/01-tdd-x.md\n",
    );
    {
      using _env = scopedEnv({ KEYLIGHT_TASK: "beta" });
      expect((await keylight("task", "show")).stdout).toStartWith("task   beta\n");
      expect((await keylight("task", "show", "--task", "alpha")).stdout).toStartWith("task   alpha\n");
    }
    expect(existsSync(repo.folder("alpha"))).toBe(true);
  });

  test("a named task must be linked here, and a worktree without one says how to link it", async () => {
    using _repo = tempRepo();
    expect((await keylight("task", "show", "--task", "gamma")).stderr).toBe(
      'keylight: task "gamma" is not linked to this checkout.\nNext:  keylight task link gamma\n',
    );
    expect(await keylight("task", "show")).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "keylight: no task is linked to this checkout. `keylight task list` shows the ones stored for demo-repo.\n" +
        "Next:  keylight task link <task>\n",
    });
  });

  test("outside a repository nothing runs", async () => {
    using repo = tempRepo();
    process.chdir(repo.outside);
    expect(await keylight("task", "list")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: not inside a git repository\n",
    });
  });
});
