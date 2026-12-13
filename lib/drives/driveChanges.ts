// What a drive_terminal command changed: a push's drive listed before and after, a pull's workspace files changed
// since it began. It never reads a file or follows a link, and a cage cannot fake a change time (cp -p sets mtime).
import { execFile, spawn } from "child_process";
import os from "os";
import { RootedDir, statEntry } from "@/lib/files/rootedFs";
import { formatOutputBytes } from "@/lib/infra/limits";

/** Past this many entries the drive is not listed, and the push says its overwrites went unchecked. */
export const DRIVE_SNAPSHOT_MAX_ENTRIES = 100_000;
/** Names shown per kind of change; the rest are counted. */
export const DRIVE_CHANGES_LISTED = 20;
/** Past this many entries a workspace is not listed, and the pull says its copies went unchecked. */
export const WORKSPACE_SCAN_MAX_ENTRIES = 1_000_000;

/** Every non-directory entry by its drive-relative path, stamped with inode, size and change time. */
export type DriveSnapshot = Map<string, string>;

export interface DriveChanges {
  overwritten: string[];
  deleted: string[];
  created: string[];
  /** The size of the created files together. */
  createdBytes: number;
}

/** The files a pull's command created or changed in the workspace, and their size together. */
export interface CopiedFiles {
  files: string[];
  bytes: number;
}

/** A non-directory entry a listing met: its path under the listed folder, its stamp, size and change time. */
export interface ListedEntry {
  rel: string;
  stamp: string;
  size: number;
  ctimeMs: number;
}

/** Calls onEntry for each non-directory entry; false when the folder is too large or could not be read. */
export type Lister = (dir: string, maxEntries: number, onEntry: (entry: ListedEntry) => void) => Promise<boolean>;

class TooManyEntries extends Error {}

/** Undefined when the drive is too large or could not be read: a failed listing never blocks the push. */
export async function snapshotDrive(
  driveDir: string,
  maxEntries = DRIVE_SNAPSHOT_MAX_ENTRIES,
): Promise<DriveSnapshot | undefined> {
  return (await findPrints()) ? snapshotWithFind(driveDir, maxEntries) : snapshotByWalk(driveDir, maxEntries);
}

export const snapshotWithFind = (dir: string, maxEntries = DRIVE_SNAPSHOT_MAX_ENTRIES) =>
  snapshotWith(findEntries, dir, maxEntries);
export const snapshotByWalk = (dir: string, maxEntries = DRIVE_SNAPSHOT_MAX_ENTRIES) =>
  snapshotWith(walkEntries, dir, maxEntries);

async function snapshotWith(list: Lister, dir: string, maxEntries: number): Promise<DriveSnapshot | undefined> {
  const snapshot: DriveSnapshot = new Map();
  return (await list(dir, maxEntries, (entry) => snapshot.set(entry.rel, entry.stamp))) ? snapshot : undefined;
}

// One pass, keeping only what changed since sinceMs, so a large workspace (node_modules) costs no snapshot.
// Undefined when the workspace is too large or could not be read; changes by other processes show too.
export async function listChangedSince(
  dir: string,
  sinceMs: number,
  maxEntries = WORKSPACE_SCAN_MAX_ENTRIES,
  list?: Lister,
): Promise<CopiedFiles | undefined> {
  const files: string[] = [];
  let bytes = 0;
  const lister = list ?? ((await findPrints()) ? findEntries : walkEntries);
  const listed = await lister(dir, maxEntries, (entry) => {
    if (entry.ctimeMs < sinceMs) return;
    files.push(entry.rel);
    bytes += entry.size;
  });
  return listed ? { files: files.sort(), bytes } : undefined;
}

let printing: Promise<boolean> | undefined;

// GNU find (the app's image, CI) and bfs list ~100k files several times faster than a walk paying an lstat
// round trip per file, without holding the event loop; BSD find has no -printf, so a stock macOS walks.
function findPrints(): Promise<boolean> {
  printing ??= new Promise((resolve) => {
    execFile("find", [os.tmpdir(), "-maxdepth", "0", "-printf", "%y"], (err, stdout) =>
      resolve(!err && stdout === "d"),
    );
  });
  return printing;
}

// One NUL-ended record per entry, so any name parses: its type, its stamp, then its path under the folder.
const FIND_FORMAT = "%y %i:%s:%C@ %P\\0";
// The one error a listing outlives: an entry another agent removed between find reading its folder and its stat.
const VANISHED = /no such file or directory/i;
const MAX_FIND_ERRORS = 4_096;

export const findEntries: Lister = async (dir, maxEntries, onEntry) => {
  // A missing folder must not pass for an empty one: find would only report its root as vanished.
  const root = await statEntry(dir, "").catch(() => undefined);
  if (!root?.isDirectory()) return false;
  return new Promise((resolve) => {
    let seen = 0;
    let tooMany = false;
    let rest = Buffer.alloc(0);
    let errors = "";
    const proc = spawn("find", ["-P", dir, "-mindepth", "1", "-printf", FIND_FORMAT], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LC_ALL: "C" },
    });
    proc.stdout.on("data", (chunk: Buffer) => {
      if (tooMany) return;
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let start = 0;
      for (let end = buf.indexOf(0); end !== -1; end = buf.indexOf(0, start)) {
        const record = buf.toString("utf8", start, end);
        start = end + 1;
        if (++seen > maxEntries) {
          tooMany = true;
          proc.kill();
          return;
        }
        if (record[0] === "d") continue;
        const stampEnd = record.indexOf(" ", 2);
        const stamp = record.slice(2, stampEnd);
        const [, size, ctime] = stamp.split(":");
        onEntry({ rel: record.slice(stampEnd + 1), stamp, size: Number(size), ctimeMs: Number(ctime) * 1000 });
      }
      rest = Buffer.from(buf.subarray(start));
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      if (errors.length < MAX_FIND_ERRORS) errors += chunk.toString();
    });
    proc.on("error", () => resolve(false));
    proc.on("close", (code) => {
      const vanishedOnly =
        errors.length < MAX_FIND_ERRORS &&
        errors
          .trim()
          .split("\n")
          .every((l) => VANISHED.test(l));
      resolve(!tooMany && (code === 0 || vanishedOnly));
    });
  });
};

export const walkEntries: Lister = async (dir, maxEntries, onEntry) => {
  let seen = 0;
  const walk = async (folder: RootedDir): Promise<void> => {
    const entries = await folder.entries();
    seen += entries.length;
    if (seen > maxEntries) throw new TooManyEntries();
    const files = entries.filter((entry) => !entry.isDirectory());
    await Promise.all(
      files.map(async (entry) => {
        // An entry removed between readdir and lstat (another agent at work) is simply not there.
        const stat = await folder.lstat(entry.name, { bigint: true }).catch(() => undefined);
        if (!stat) return;
        onEntry({
          rel: folder.childRel(entry.name),
          stamp: `${stat.ino}:${stat.size}:${stat.ctimeNs}`,
          size: Number(stat.size),
          ctimeMs: Number(stat.ctimeNs) / 1e6,
        });
      }),
    );
    for (const entry of entries.filter((e) => e.isDirectory())) {
      const child = await folder.openDir(entry.name);
      try {
        await walk(child);
      } finally {
        await child.close();
      }
    }
  };
  let root: RootedDir | undefined;
  try {
    root = await RootedDir.openRoot(dir);
    await walk(root);
    return true;
  } catch {
    return false;
  } finally {
    await root?.close();
  }
};

/** A path kept but restamped was overwritten (cp, mv over it, a redirect); one gone was deleted. */
export function diffDriveSnapshots(before: DriveSnapshot, after: DriveSnapshot): DriveChanges {
  const overwritten: string[] = [];
  const deleted: string[] = [];
  for (const [rel, stamp] of before) {
    const now = after.get(rel);
    if (now === undefined) deleted.push(rel);
    else if (now !== stamp) overwritten.push(rel);
  }
  const created: string[] = [];
  let createdBytes = 0;
  for (const [rel, stamp] of after) {
    if (before.has(rel)) continue;
    created.push(rel);
    createdBytes += Number(stamp.split(":")[1]) || 0;
  }
  return { overwritten: overwritten.sort(), deleted: deleted.sort(), created: created.sort(), createdBytes };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function wasOrWere(paths: string[]): string {
  return paths.length === 1 ? "was" : "were";
}

function listed(paths: string[]): string {
  const shown = paths.slice(0, DRIVE_CHANGES_LISTED).join(", ");
  const rest = paths.length - DRIVE_CHANGES_LISTED;
  return rest > 0 ? `${shown}, +${rest} more` : shown;
}

// A push's receipt, at the head of its result. Changes by another agent during the command show too, hence the
// wording; after a failed command, what did change is called partial.
export function formatDriveChanges(driveName: string, changes: DriveChanges | undefined, failed = false): string[] {
  const drive = `drive "${driveName}"`;
  if (!changes) return [`[changes] Drive "${driveName}" could not be checked for overwritten files.`];
  const lines: string[] = [];
  if (changes.created.length) {
    lines.push(
      `${failed ? "[partial] Pushed" : "Pushed"} ${plural(changes.created.length, "new file")} to ${drive}` +
        `${failed ? " before it stopped" : ""} (${formatOutputBytes(changes.createdBytes)}): ${listed(changes.created)}`,
    );
  }
  if (changes.overwritten.length) {
    lines.push(
      `[overwrote] ${plural(changes.overwritten.length, "existing file")} on ${drive} ` +
        `${wasOrWere(changes.overwritten)} overwritten during this command: ${listed(changes.overwritten)}`,
    );
  }
  if (changes.deleted.length) {
    lines.push(
      `[deleted] ${plural(changes.deleted.length, "file")} on ${drive} ${wasOrWere(changes.deleted)} deleted ` +
        `during this command: ${listed(changes.deleted)}`,
    );
  }
  return lines.length ? lines : [`[nothing pushed] No file on ${drive} changed.`];
}

/** A pull's receipt, at the head of its result: what landed in the workspace, or that nothing did. */
export function formatPullReceipt(copied: CopiedFiles | undefined, failed = false): string {
  if (!copied) return "[copied] Your workspace could not be checked for copied files.";
  if (!copied.files.length) return "[nothing copied] No file in your workspace changed.";
  return (
    `${failed ? "[partial] Copied" : "Copied"} ${plural(copied.files.length, "file")} into your workspace` +
    `${failed ? " before it stopped" : ""} (${formatOutputBytes(copied.bytes)}): ${listed(copied.files)}`
  );
}
