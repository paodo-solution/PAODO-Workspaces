// What a push or a pull reports it changed, on a real folder and with both ways of listing it: overwrites
// whatever the tool, deletions, new files, any name, a link never followed, and a folder too large to list.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DRIVE_CHANGES_LISTED,
  diffDriveSnapshots,
  findEntries,
  formatDriveChanges,
  formatPullReceipt,
  listChangedSince,
  snapshotByWalk,
  snapshotDrive,
  snapshotWithFind,
  walkEntries,
  type DriveSnapshot,
  type Lister,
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
const LISTINGS: Array<{ method: string; list: List; entries: Lister }> = [
  ...(findPrints() ? [{ method: "find", list: snapshotWithFind, entries: findEntries }] : []),
  { method: "a walk", list: snapshotByWalk, entries: walkEntries },
];

// Some filesystems stamp change times coarsely; a real push waits far longer for its cage to start.
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  fs.rmSync(DRIVE, { recursive: true, force: true });
  fs.mkdirSync(DRIVE);
});

describe.each(LISTINGS)("listing a drive with $method, and diffDriveSnapshots", ({ list, entries }) => {
  async function snap(): Promise<DriveSnapshot> {
    const snapshot = await list(DRIVE);
    if (!snapshot) throw new Error("snapshot failed");
    return snapshot;
  }

  it("reports nothing when nothing changed", async () => {
    put("a.json");
    put("deep/b.json");
    expect(diffDriveSnapshots(await snap(), await snap())).toEqual({
      overwritten: [],
      deleted: [],
      created: [],
      createdBytes: 0,
    });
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
      created: ["fresh/d.json", "results/new.json"],
      createdBytes: 4,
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
      created: [],
      createdBytes: 0,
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

  it("lists only the files changed since a moment, nested and overwritten ones included, with their size", async () => {
    put("old.json");
    put("deep/kept.json");
    put("deep/replaced.json");
    await tick();
    const since = Date.now();
    await tick();
    put("deep/replaced.json", "v2 longer");
    put("downloads/docs/a b.md", "abc");
    expect(await listChangedSince(DRIVE, since, undefined, entries)).toEqual({
      files: ["deep/replaced.json", "downloads/docs/a b.md"],
      bytes: 12,
    });
    expect(await listChangedSince(DRIVE, Date.now() + 60_000, undefined, entries)).toEqual({ files: [], bytes: 0 });
  });

  it("gives up on changes past the entry cap, or in a folder that cannot be read", async () => {
    put("a");
    put("b");
    expect(await listChangedSince(DRIVE, 0, 1, entries)).toBeUndefined();
    expect(await listChangedSince(path.join(ROOT, "missing"), 0, undefined, entries)).toBeUndefined();
  });
});

describe("snapshotDrive", () => {
  it("lists the drive with whichever method this machine has", async () => {
    put("a.json");
    expect([...((await snapshotDrive(DRIVE)) ?? new Map()).keys()]).toEqual(["a.json"]);
  });
});

const NOTHING = { overwritten: [], deleted: [], created: [], createdBytes: 0 };

describe("formatDriveChanges", () => {
  it("names the new files with their size, then what was overwritten and deleted", () => {
    const changes = {
      overwritten: ["a.json"],
      deleted: ["b.json", "c.json"],
      created: ["r/x.md", "y.md"],
      createdBytes: 4096,
    };
    expect(formatDriveChanges("docs", changes)).toEqual([
      'Pushed 2 new files to drive "docs" (4.0KB): r/x.md, y.md',
      '[overwrote] 1 existing file on drive "docs" was overwritten during this command: a.json',
      '[deleted] 2 files on drive "docs" were deleted during this command: b.json, c.json',
    ]);
  });

  it("calls what a failed command pushed partial", () => {
    expect(formatDriveChanges("docs", { ...NOTHING, created: ["half.md"], createdBytes: 4 }, true)).toEqual([
      '[partial] Pushed 1 new file to drive "docs" before it stopped (4B): half.md',
    ]);
  });

  it("lists the first names and counts the rest", () => {
    const many = Array.from({ length: DRIVE_CHANGES_LISTED + 5 }, (_, i) => `f${String(i).padStart(2, "0")}`);
    const [line] = formatDriveChanges("docs", { ...NOTHING, overwritten: many });
    expect(line).toContain(`${DRIVE_CHANGES_LISTED + 5} existing files`);
    expect(line).toContain(`f${DRIVE_CHANGES_LISTED - 1}, +5 more`);
    expect(line).not.toContain(`f${DRIVE_CHANGES_LISTED},`);
  });

  it("says when nothing was pushed, and when the drive could not be checked", () => {
    expect(formatDriveChanges("docs", NOTHING)).toEqual(['[nothing pushed] No file on drive "docs" changed.']);
    expect(formatDriveChanges("docs", undefined)).toEqual([
      '[changes] Drive "docs" could not be checked for overwritten files.',
    ]);
  });
});

describe("formatPullReceipt", () => {
  it("names the files a pull copied, with their size, and calls a failed one's partial", () => {
    const copied = { files: ["downloads/docs/a.md"], bytes: 2048 };
    expect(formatPullReceipt(copied)).toBe("Copied 1 file into your workspace (2.0KB): downloads/docs/a.md");
    expect(formatPullReceipt(copied, true)).toBe(
      "[partial] Copied 1 file into your workspace before it stopped (2.0KB): downloads/docs/a.md",
    );
  });

  it("says when nothing was copied, and when the workspace could not be checked", () => {
    expect(formatPullReceipt({ files: [], bytes: 0 })).toBe("[nothing copied] No file in your workspace changed.");
    expect(formatPullReceipt(undefined)).toBe("[copied] Your workspace could not be checked for copied files.");
  });
});
