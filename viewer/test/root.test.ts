// What a path below a base names and what a directory lists, over a temporary
// root with a directory beside it that nothing may reach.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNoSuchPath, list, lookup, relativeInRoot } from "../root";

const base = realpathSync(mkdtempSync(join(tmpdir(), "keylight-root-")));
const root = join(base, "artifacts");
const outside = join(base, "outside");
const task = join(root, "repo", "task");

mkdirSync(join(task, "reviews"), { recursive: true });
mkdirSync(outside);
for (const name of ["01-tdd-x.md", "page.html", "chart.svg", "data.json", ".hidden.md"]) {
  writeFileSync(join(task, name), "x");
}
writeFileSync(join(outside, "secret.md"), "secret");
symlinkSync(join(outside, "secret.md"), join(task, "escape.md"));
symlinkSync(join(task, "01-tdd-x.md"), join(task, "alias.md"));
symlinkSync(join(task, "gone.md"), join(task, "broken.md"));
symlinkSync(outside, join(root, "repo", "away"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("lookup", () => {
  test("names a file or directory below the base, with its kind, size and path from the base", () => {
    expect(lookup(root, "repo/task/01-tdd-x.md")).toMatchObject({
      abs: join(task, "01-tdd-x.md"),
      rel: "repo/task/01-tdd-x.md",
      name: "01-tdd-x.md",
      kind: "doc",
      size: 1,
    });
    expect(lookup(root, "repo/task")?.kind).toBe("dir");
    expect(lookup(root, "")).toMatchObject({ rel: "", kind: "dir" });
    expect(lookup(root, "repo/task/data.json")?.kind).toBe("file");
    expect(lookup(root, "repo/task/alias.md")?.rel).toBe("repo/task/alias.md");
  });

  test("is null for a path outside the base, by .., an absolute path or a symlink, and for one naming no file", () => {
    for (const rel of [
      "../outside/secret.md",
      join(outside, "secret.md"),
      "repo/task/escape.md",
      "repo/away/secret.md",
      "repo/task/broken.md",
      "repo/task/missing.md",
      "repo/task/01-tdd-x.md/below",
      "repo/task\0.md",
    ]) {
      expect([rel, lookup(root, rel)]).toEqual([rel, null]);
    }
  });
});

describe("list", () => {
  test("shows documents, artifacts and directories in name order, never a hidden, unknown or escaping one", () => {
    expect(list(root, task).map(({ name, kind }) => `${kind} ${name}`)).toEqual([
      "doc 01-tdd-x.md",
      "doc alias.md",
      "image chart.svg",
      "html page.html",
      "dir reviews",
    ]);
  });

  test("throws a no-such-path error for a directory that names no file, such as one removed mid-request", () => {
    let thrown: unknown;
    try {
      list(root, join(task, "missing"));
    } catch (error) {
      thrown = error;
    }
    expect(isNoSuchPath(thrown)).toBe(true);
    expect(isNoSuchPath(new Error("other"))).toBe(false);
  });
});

describe("relativeInRoot", () => {
  test("is where a path is below the root once symlinks resolve, or null outside it or naming no file", () => {
    expect(relativeInRoot(root, join(task, "alias.md"))).toBe("repo/task/01-tdd-x.md");
    expect(relativeInRoot(root, root)).toBe("");
    expect(relativeInRoot(root, join(task, "escape.md"))).toBeNull();
    expect(relativeInRoot(root, join(task, "missing.md"))).toBeNull();
  });
});
