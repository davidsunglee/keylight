import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeHarness, keylight, tempRepo } from "./support";

const refused = (message: string, next: string) => ({
  code: 1,
  stdout: "",
  stderr: `keylight: ${message}\nNext:  ${next}\n`,
});

describe.serial("help", () => {
  test("keylight, help, --help and -h list every entity and its verbs, whatever the options say", async () => {
    using _repo = tempRepo();
    const help = await keylight();
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    expect(help.stdout.split("\n").slice(0, 6)).toEqual([
      "keylight task       show · list · link · next · seed · start · run · status · settings · wait · worktree · scratch",
      "keylight step       open · deliver · review · ack · answer · hold · release · tell · note · reopen · event · gate",
      "keylight workflow   list · show",
      "keylight profile    list · show",
      "keylight config     show",
      "keylight viewer     serve · stop · open · url",
    ]);
    expect(help.stdout).toContain("\nkeylight <entity> --help   that entity's commands and their options\n");
    expect(help.stdout).toEndWith(
      [
        "Options of every command:",
        "  --root DIR        the artifact root; KEYLIGHT_ROOT, default ~/Artifacts",
        "  --port N          the viewer's port; KEYLIGHT_PORT, default 4747",
        "  --public-url URL  the base of printed links, such as a Tailscale address; KEYLIGHT_PUBLIC_URL",
        "  --config DIR      settings, prompts and themes; KEYLIGHT_CONFIG, default $XDG_CONFIG_HOME/keylight or ~/.config/keylight",
        "",
      ].join("\n"),
    );
    for (const argv of [["help"], ["--help"], ["-h"], ["help", "--port", "0"]]) {
      expect(await keylight(...argv)).toEqual(help);
    }
  });

  test("an entity alone, or with --help, lists its commands with their arguments and options", async () => {
    using _repo = tempRepo();
    const task = await keylight("task");
    expect(task.code).toBe(0);
    const lines = task.stdout.split("\n");
    expect(lines[0]).toMatch(/^keylight task show {2,}the task linked to this checkout and its files$/);
    expect(lines[1]).toBe("       [--task TASK]");
    expect(task.stdout).toMatch(/\nkeylight task next <kind> <slug> {2,}path for the next numbered document/);
    expect(task.stdout).toContain("\n       [--from STEP] [--fresh] [--until STEP] [--dry-run] [--note TEXT]");
    expect(task.stdout).toEndWith(
      "\nkeylight task <command> --help   that command's options in full\n" +
        "To see the task linked to this checkout: keylight task show\n",
    );
    expect(await keylight("task", "--help")).toEqual(task);
    expect(await keylight("task", "-h")).toEqual(task);

    const step = (await keylight("step")).stdout;
    expect(step).toStartWith("keylight step open    ");
    expect(step).toContain(
      "\n       [--task TASK] [--take-over] [--workflow NAME] [--profile NAME]\nkeylight step deliver ",
    );
    expect(step).toContain("\nkeylight step review ");
    expect(step).toContain("\n       [--boundary NAME] [--prompt PATH] [--round N] [--harness claude|codex]");
    expect(step).toContain("\nkeylight step answer <done | done-stop | open>   ");
    expect(step).toContain("\nkeylight step hold <step>");
    expect(step).toContain("\nkeylight step release <step>");
    expect(step).toContain("\nkeylight step event <kind>   ");
    expect(step).toContain("\nkeylight step gate [step] <gate>   ");
    const viewer = (await keylight("viewer", "--help")).stdout;
    for (const verb of ["serve", "stop", "open [path]", "url [path]"])
      expect(viewer).toContain(`keylight viewer ${verb} `);
    expect(viewer).toContain("\n       [--no-open]\n");
  });

  test("--help or -h anywhere after a command prints that command's help and runs nothing", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    const help = await keylight("task", "run", "--help");
    expect(help.code).toBe(0);
    const lines = help.stdout.split("\n");
    expect(lines[0]).toBe("keylight task run   continue the task's workflow");
    expect(lines).toContain("  --from STEP      go back to a step and resume its session");
    expect(lines).toContain("  --dry-run        print each step's session instead of starting it");
    expect(help.stdout).toContain(
      "A supervised run resumes the open supervised step when it is in the requested range.",
    );
    expect(lines.at(-2)).toBe("Options of every command: --root --port --public-url --config   (keylight --help)");
    expect(await keylight("task", "run", "-h")).toEqual(help);
    expect(await keylight("task", "run", "--from", "tdd", "--help")).toEqual(help);

    const start = await keylight("task", "start", "a description", "--help");
    expect(start.stdout).toStartWith(
      'keylight task start <ticket | "description">   create a task and run its workflow\n',
    );
    expect((await keylight("step", "gate", "--help")).stdout).toContain(
      "\nThe step is KEYLIGHT_STEP when only the gate is given.\n",
    );
    expect(harness.launches()).toEqual([]);
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
  });
});

describe.serial("dispatch", () => {
  test("a removed spelling fails and names its replacement with the same arguments", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    for (const [argv, now] of [
      [["start", "Fix the flaky test", "--no-run"], "task start 'Fix the flaky test' --no-run"],
      [["run", "--from", "tdd"], "task run --from tdd"],
      [["status"], "task status"],
      [["worktree"], "task worktree"],
      [["scratch", "--folder"], "task scratch --folder"],
      [["task", "new", "other"], "task link other"],
      [["gate", "tdd", "system-design"], "step gate tdd system-design"],
      [["serve"], "viewer serve"],
      [["stop"], "viewer stop"],
      [["view", "--no-open"], "viewer open --no-open"],
      [["url", "task.md"], "viewer url task.md"],
    ] as const) {
      const old = [argv[0], ...(argv[0] === "task" ? [argv[1]] : [])].join(" ");
      const replacement = now.split(" ").slice(0, 2).join(" ");
      expect(await keylight(...argv)).toEqual(
        refused(`"keylight ${old}" is now "keylight ${replacement}".`, `keylight ${now}`),
      );
    }
    expect(harness.launches()).toEqual([]);
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
    expect(existsSync(repo.folder("other"))).toBe(false);
  });

  test("an unknown entity or verb names itself and points at the narrowest help", async () => {
    using _repo = tempRepo();
    for (const name of ["nope", "constructor", ""]) {
      expect(await keylight(name)).toEqual(refused(`unknown command "keylight ${name}".`, "keylight --help"));
    }
    for (const verb of ["bogus", "constructor", "open"]) {
      expect(await keylight("task", verb)).toEqual(
        refused(`unknown command "keylight task ${verb}".`, "keylight task --help"),
      );
    }
  });

  test("options before the command are refused, with the help of the level they were given at", async () => {
    using _repo = tempRepo({ tasks: ["demo"] });
    expect(await keylight("--root", "/tmp", "task", "show")).toEqual(
      refused("options go after the command: keylight <entity> <command> --root", "keylight --help"),
    );
    expect(await keylight("task", "--task", "demo", "show")).toEqual(
      refused("options go after the command: keylight task <command> --task", "keylight task --help"),
    );
  });

  test("a command accepts only the options it declares, and refuses the rest before doing anything", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using harness = fakeHarness();
    for (const [argv, option, path] of [
      [["task", "run", "--form", "tdd"], "--form", "task run"],
      [["task", "run", "--dryrun"], "--dryrun", "task run"],
      [["task", "run", "--untill=tdd"], "--untill", "task run"],
      [["task", "run", "-x"], "-x", "task run"],
      [["task", "status", "--from", "tdd"], "--from", "task status"],
      [["task", "start", "Fix it", "--fresh"], "--fresh", "task start"],
      [["task", "show", "--folder"], "--folder", "task show"],
      [["task", "list", "--task", "demo"], "--task", "task list"],
      [["viewer", "url", "--no-open"], "--no-open", "viewer url"],
    ] as const) {
      expect(await keylight(...argv)).toEqual(refused(`unknown option "${option}".`, `keylight ${path} --help`));
    }
    expect(harness.launches()).toEqual([]);
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
  });

  test("a missing value, a value given to a switch and arguments to a command that takes none are refused", async () => {
    using _repo = tempRepo({ tasks: ["demo"] });
    const help = "keylight task run --help";
    expect(await keylight("task", "run", "--until")).toEqual(refused("--until needs a value.", help));
    expect(await keylight("task", "run", "--dry-run=yes")).toEqual(refused("--dry-run takes no value.", help));
    expect(await keylight("task", "run", "--note", "--fresh is wrong")).toEqual(
      refused("--note needs a value. Write a value that starts with a dash as --note=VALUE.", help),
    );
    expect(await keylight("task", "status", "tdd", "two words")).toEqual(
      refused(
        'keylight task status takes no arguments, and was given "tdd" "two words".',
        "keylight task status --help",
      ),
    );
  });

  test("a value that starts with a dash is given with =", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    using _harness = fakeHarness();
    const result = await keylight("task", "run", "--dry-run", "--note=--help is not handled");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("▸ research-questions");
    expect(result.stdout).toContain("note: --help is not handled");
    expect(existsSync(join(repo.folder("demo"), ".keylight.json"))).toBe(false);
  });

  test.each([
    ["task link", "demo"],
    ["task next", "tdd design"],
    ["step answer", "done"],
    ["step gate", "tdd system-design"],
    ["step event", "prompt"],
    ["viewer url", "code.md"],
    ["viewer open", "code.md"],
  ])("%s refuses extra words before acting", async (command, args) => {
    using _repo = tempRepo();
    const result = await keylight(...command.split(" "), ...args.split(" "), "extra");
    expect(result.code).toBe(1);
    expect(result.stderr).toStartWith(`keylight: too many arguments for keylight ${command} `);
    expect(result.stderr).toEndWith(`Next:  keylight ${command} --help\n`);
  });

  test("an invalid port is reported as a configuration error", async () => {
    using _repo = tempRepo();
    expect(await keylight("viewer", "stop", "--port", "0")).toEqual({
      code: 1,
      stdout: "",
      stderr: "keylight: Invalid port: 0\n",
    });
  });

  test("a broken settings file is reported as one line and exit 1", async () => {
    using repo = tempRepo({ tasks: ["demo"] });
    const file = join(repo.configDir, "config.yaml");
    writeFileSync(file, "workflows:\n  mine: { description: A test workflow., steps: [nope] }\n");
    expect(await keylight("task", "status")).toEqual({
      code: 1,
      stdout: "",
      stderr: `keylight: ${file}: workflow "mine" names an unknown step "nope"\n`,
    });
  });
});
