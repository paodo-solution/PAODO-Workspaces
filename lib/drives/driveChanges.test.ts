// What a push reports it changed on a drive, on a real folder and with both ways of listing it: overwrites
// whatever the tool, deletions, new files, any name, a link never followed, and a drive too large to list.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DRIVE_CHANGES_LISTED,
  diffDriveSnapshots,
  formatDriveChanges,
  snapshotByWalk,
  snapshotDrive,
  snapshotWithFind,
  type DriveSnapshot,
} from "./driveChanges";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drive-changes-test-")));
const DRIVE = path.join(ROOT, "drive");
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function put(rel: string, content = "v1") {
  fs.mkdirSync(path.dirname(path.join(DRIVE, rel)), { recursive: true });
  fs.writeFileSync(path.join(DRIVE, rel), content);
}

/** Whether this machine's find can list a drive (GNU find, bfs); a stock macOS find cannot, and walks. */
function findPrints(): boolean {
  try {
    const out = execFileSync("find", [os.tmpdir(), "-maxdepth", "0", "-printf", "%y"], { stdio: "pipe" });
    return out.toString() === "d";
  } catch {
    return false;
  }
}

type List = typeof snapshotDrive;
const LISTINGS: Array<{ method: string; list: List }> = [
  ...(findPrints() ? [{ method: "find", list: snapshotWithFind }] : []),
  { method: "a walk", list: snapshotByWalk },
];

// Some filesystems stamp change times coarsely; a real push waits far longer for its cage to start.
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  fs.rmSync(DRIVE, { recursive: true, force: true });
  fs.mkdirSync(DRIVE);
});

describe.each(LISTINGS)("listing a drive with $method, and diffDriveSnapshots", ({ list }) => {
  async function snap(): Promise<DriveSnapshot> {
    const snapshot = await list(DRIVE);
    if (!snapshot) throw new Error("snapshot failed");
    return snapshot;
  }

  it("reports nothing when nothing changed", async () => {
    put("a.json");
    put("deep/b.json");
    expect(diffDriveSnapshots(await snap(), await snap())).toEqual({ overwritten: [], deleted: [], created: 0 });
  });

  it("tells overwritten, deleted and new files apart, nested ones included", async () => {
    put("keep.json");
    put("results/a.json");
    put("results/b.json");
    put("old/c.json");
    const before = await snap();
    await tick();
    put("results/a.json", "v2 longer");
    fs.rmSync(path.join(DRIVE, "old"), { recursive: true });
    put("results/new.json");
    put("fresh/d.json");
    expect(diffDriveSnapshots(before, await snap())).toEqual({
      overwritten: ["results/a.json"],
      deleted: ["old/c.json"],
      created: 2,
    });
  });

  it("sees an overwrite that kept the size and copied the old times back, as cp -p does", async () => {
    put("a.json", "v1");
    const { atime, mtime } = fs.statSync(path.join(DRIVE, "a.json"));
    const before = await snap();
    await tick();
    put("a.json", "v2");
    fs.utimesSync(path.join(DRIVE, "a.json"), atime, mtime);
    expect(diffDriveSnapshots(before, await snap()).overwritten).toEqual(["a.json"]);
  });

  it("sees a file replaced by a rename over it, as mv does", async () => {
    put("a.json", "v1");
    put("staging.json", "v1");
    const before = await snap();
    fs.renameSync(path.join(DRIVE, "staging.json"), path.join(DRIVE, "a.json"));
    expect(diffDriveSnapshots(before, await snap())).toEqual({
      overwritten: ["a.json"],
      deleted: ["staging.json"],
      created: 0,
    });
  });

  it("lists a link as an entry and never walks through it", async () => {
    const outside = path.join(ROOT, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.txt"), "x");
    fs.symlinkSync(outside, path.join(DRIVE, "bridge"));
    expect([...(await snap()).keys()]).toEqual(["bridge"]);
  });

  it("reads any name, a space or a newline included", async () => {
    put("a b/f 1.txt");
    put("new\nline.txt");
    expect([...(await snap()).keys()].sort()).toEqual(["a b/f 1.txt", "new\nline.txt"]);
  });

  it("gives up on a drive past the entry cap, or one that cannot be read", async () => {
    put("a");
    put("b");
    put("sub/c");
    expect(await list(DRIVE, 3)).toBeUndefined();
    expect(await list(DRIVE, 4)).toBeDefined();
    expect(await list(path.join(ROOT, "missing"))).toBeUndefined();
  });
});

describe("snapshotDrive", () => {
  it("lists the drive with whichever method this machine has", async () => {
    put("a.json");
    expect([...((await snapshotDrive(DRIVE)) ?? new Map()).keys()]).toEqual(["a.json"]);
  });
});

describe("formatDriveChanges", () => {
  it("names what was overwritten and deleted, and counts new files", () => {
    expect(formatDriveChanges("docs", { overwritten: ["a.json"], deleted: ["b.json", "c.json"], created: 3 })).toEqual([
      '[overwrote] 1 existing file on drive "docs" changed during this command: a.json',
      '[deleted] 2 files on drive "docs" disappeared during this command: b.json, c.json',
      '[new] 3 new files on drive "docs".',
    ]);
  });

  it("lists the first names and counts the rest", () => {
    const many = Array.from({ length: DRIVE_CHANGES_LISTED + 5 }, (_, i) => `f${String(i).padStart(2, "0")}`);
    const [line] = formatDriveChanges("docs", { overwritten: many, deleted: [], created: 0 });
    expect(line).toContain(`${DRIVE_CHANGES_LISTED + 5} existing files`);
    expect(line).toContain(`f${DRIVE_CHANGES_LISTED - 1}, +5 more`);
    expect(line).not.toContain(`f${DRIVE_CHANGES_LISTED},`);
  });

  it("stays quiet when nothing changed, and says so when the drive could not be checked", () => {
    expect(formatDriveChanges("docs", { overwritten: [], deleted: [], created: 0 })).toEqual([]);
    expect(formatDriveChanges("docs", undefined)).toEqual([
      '[changes] Drive "docs" could not be checked for overwritten files.',
    ]);
  });
});
