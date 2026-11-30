// What a path below a base names and what a directory lists, over a temporary
// root with a directory beside it that nothing may reach.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNoSuchPath, list, lookup, relativeInRoot } from "../root";

const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "keylight-root-")));
const root = join(base, "artifacts");
const outside = join(base, "outside");
const task = join(root, "repo", "task");

fs.mkdirSync(join(task, "reviews"), { recursive: true });
fs.mkdirSync(outside);
for (const name of ["01-tdd-x.md", "page.html", "chart.svg", "data.json", ".hidden.md"]) {
  fs.writeFileSync(join(task, name), "x");
}
fs.writeFileSync(join(outside, "secret.md"), "secret");
fs.symlinkSync(join(outside, "secret.md"), join(task, "escape.md"));
fs.symlinkSync(join(task, "01-tdd-x.md"), join(task, "alias.md"));
fs.symlinkSync(join(task, "gone.md"), join(task, "broken.md"));
fs.symlinkSync(outside, join(root, "repo", "away"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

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

  test("leaves out an entry it cannot describe, such as one removed or unreadable after the directory was read", () => {
    const stat = spyOn(fs, "statSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    try {
      expect(list(root, task)).toEqual([]);
    } finally {
      stat.mockRestore();
    }
  });
});

describe("relativeInRoot", () => {
  test("is where a path is below the root once symlinks resolve, or null outside it or naming no file", () => {
    expect(relativeInRoot(root, join(task, "alias.md"))).toBe("repo/task/01-tdd-x.md");
    expect(relativeInRoot(root, root)).toBe("");
    expect(relativeInRoot(root, join(task, "escape.md"))).toBeNull();
    expect(relativeInRoot(root, join(task, "missing.md"))).toBeNull();
  });

  test("throws any other failure to resolve a path, such as a directory it may not search", () => {
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const fail = () => {
      throw denied;
    };
    const resolve = spyOn(fs, "realpathSync").mockImplementation(Object.assign(fail, { native: fail }));
    try {
      expect(() => relativeInRoot(root, task)).toThrow(denied);
    } finally {
      resolve.mockRestore();
    }
  });
});
