import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { removeOwnedTree } from "./removeOwnedTree";

// Root ignores permission bits, so these cases prove nothing there.
const asRoot = process.getuid?.() === 0;

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "remove-owned-tree-"));
});

afterEach(async () => {
  await chmodTree(base);
  await rm(base, { recursive: true, force: true });
});

// Test cleanup only: lets afterEach remove whatever a failed case left read-only.
async function chmodTree(dir: string): Promise<void> {
  if (!existsSync(dir) || !(await lstat(dir)).isDirectory()) return;
  await chmod(dir, 0o700);
  for (const name of await readdir(dir)) await chmodTree(path.join(dir, name));
}

describe("removeOwnedTree", () => {
  it.skipIf(asRoot)("removes a tree whose directories a tool made read-only, as Go does its module cache", async () => {
    const home = path.join(base, "home");
    const deep = path.join(home, "gopath/pkg/mod/github.com/x/hey@v0.1.5/.github");
    await mkdir(deep, { recursive: true });
    await writeFile(path.join(deep, "ci.yml"), "on: push\n");
    await chmod(path.join(deep, "ci.yml"), 0o444);
    for (let dir = deep; dir !== home; dir = path.dirname(dir)) await chmod(dir, 0o555);

    await expect(rm(home, { recursive: true, force: true })).rejects.toMatchObject({ code: "EACCES" });
    await removeOwnedTree(home);
    expect(existsSync(home)).toBe(false);
  });

  it.skipIf(asRoot)("removes a directory closed even to reading, with content inside", async () => {
    const home = path.join(base, "home");
    const closed = path.join(home, "cache/closed");
    await mkdir(path.join(closed, "inner"), { recursive: true });
    await writeFile(path.join(closed, "inner/f.txt"), "x");
    await chmod(path.join(closed, "inner"), 0o000);
    await chmod(closed, 0o000);

    await removeOwnedTree(home);
    expect(existsSync(home)).toBe(false);
  });

  // The failed rm keeps removing siblings after it rejects, so entries vanish while the walk runs.
  it.skipIf(asRoot)("copes with entries the first rm is still removing, as in a real home", async () => {
    const home = path.join(base, "home");
    for (let i = 0; i < 200; i++) {
      await mkdir(path.join(home, `cache-${i}/a/b`), { recursive: true });
      await writeFile(path.join(home, `cache-${i}/a/b/f.txt`), "x");
    }
    const locked = path.join(home, "gopath/pkg/mod/x@v1");
    await mkdir(locked, { recursive: true });
    await writeFile(path.join(locked, "go.mod"), "module x\n");
    for (let dir = locked; dir !== home; dir = path.dirname(dir)) await chmod(dir, 0o555);

    await removeOwnedTree(home);
    expect(existsSync(home)).toBe(false);
  });

  it.skipIf(asRoot)("removes a symlink without following it: the target keeps its mode and content", async () => {
    const outside = path.join(base, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep.txt"), "app data");
    await chmod(outside, 0o555);
    const home = path.join(base, "home");
    const locked = path.join(home, "locked");
    await mkdir(locked, { recursive: true });
    await symlink(outside, path.join(locked, "link"));
    await chmod(locked, 0o555);

    await removeOwnedTree(home);
    expect(existsSync(home)).toBe(false);
    expect((await stat(outside)).mode & 0o777).toBe(0o555);
    expect(await readFile(path.join(outside, "keep.txt"), "utf8")).toBe("app data");
  });

  it("removes an ordinary tree", async () => {
    const home = path.join(base, "home");
    await mkdir(path.join(home, "a/b"), { recursive: true });
    await writeFile(path.join(home, "a/b/file.txt"), "x");
    await removeOwnedTree(home);
    expect(existsSync(home)).toBe(false);
  });

  it("does nothing for a missing directory", async () => {
    await expect(removeOwnedTree(path.join(base, "missing"))).resolves.toBeUndefined();
  });

  it("passes on an error that is not about permissions", async () => {
    await expect(removeOwnedTree(path.join(base, "bad\0name"))).rejects.toMatchObject({
      code: "ERR_INVALID_ARG_VALUE",
    });
  });
});
