// What a push changed on a drive: the app lists the drive before and after the cage and compares. It never
// reads a file or follows a link, and the cage cannot fake a change time (cp -p and touch set mtime only).
import fs from "fs/promises";
import { RootedDir } from "@/lib/files/rootedFs";

/** Past this many entries the drive is not listed, and the push says its overwrites went unchecked. */
export const DRIVE_SNAPSHOT_MAX_ENTRIES = 100_000;
/** Names shown per kind of change; the rest are counted. */
export const DRIVE_CHANGES_LISTED = 20;

/** Every non-directory entry by its drive-relative path, stamped with inode, size and change time. */
export type DriveSnapshot = Map<string, string>;

export interface DriveChanges {
  overwritten: string[];
  deleted: string[];
  created: number;
}

class TooManyEntries extends Error {}

/** Undefined when the drive is too large or could not be read: a failed listing never blocks the push. */
export async function snapshotDrive(
  driveDir: string,
  maxEntries = DRIVE_SNAPSHOT_MAX_ENTRIES,
): Promise<DriveSnapshot | undefined> {
  const snapshot: DriveSnapshot = new Map();
  let seen = 0;
  const walk = async (dir: RootedDir): Promise<void> => {
    const entries = await dir.entries();
    seen += entries.length;
    if (seen > maxEntries) throw new TooManyEntries();
    const files = entries.filter((entry) => !entry.isDirectory());
    await Promise.all(
      files.map(async (entry) => {
        // An entry removed between readdir and lstat (another agent at work) is simply not there.
        const stat = await fs.lstat(dir.childPath(entry.name), { bigint: true }).catch(() => undefined);
        if (stat) snapshot.set(dir.childRel(entry.name), `${stat.ino}:${stat.size}:${stat.ctimeNs}`);
      }),
    );
    for (const entry of entries.filter((e) => e.isDirectory())) {
      const child = await dir.openDir(entry.name);
      try {
        await walk(child);
      } finally {
        await child.close();
      }
    }
  };
  let root: RootedDir | undefined;
  try {
    root = await RootedDir.openRoot(driveDir);
    await walk(root);
    return snapshot;
  } catch {
    return undefined;
  } finally {
    await root?.close();
  }
}

/** A path kept but restamped was overwritten (cp, mv over it, a redirect); one gone was deleted. */
export function diffDriveSnapshots(before: DriveSnapshot, after: DriveSnapshot): DriveChanges {
  const overwritten: string[] = [];
  const deleted: string[] = [];
  for (const [rel, stamp] of before) {
    const now = after.get(rel);
    if (now === undefined) deleted.push(rel);
    else if (now !== stamp) overwritten.push(rel);
  }
  let created = 0;
  for (const rel of after.keys()) if (!before.has(rel)) created += 1;
  return { overwritten: overwritten.sort(), deleted: deleted.sort(), created };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function listed(paths: string[]): string {
  const shown = paths.slice(0, DRIVE_CHANGES_LISTED).join(", ");
  const rest = paths.length - DRIVE_CHANGES_LISTED;
  return rest > 0 ? `${shown}, +${rest} more` : shown;
}

/** The notes a push ends with. Changes by another agent during the command show too, hence the wording. */
export function formatDriveChanges(driveName: string, changes: DriveChanges | undefined): string[] {
  if (!changes) return [`[changes] Drive "${driveName}" could not be checked for overwritten files.`];
  const lines: string[] = [];
  if (changes.overwritten.length) {
    lines.push(
      `[overwrote] ${plural(changes.overwritten.length, "existing file")} on drive "${driveName}" changed ` +
        `during this command: ${listed(changes.overwritten)}`,
    );
  }
  if (changes.deleted.length) {
    lines.push(
      `[deleted] ${plural(changes.deleted.length, "file")} on drive "${driveName}" disappeared during this ` +
        `command: ${listed(changes.deleted)}`,
    );
  }
  if (changes.created) lines.push(`[new] ${plural(changes.created, "new file")} on drive "${driveName}".`);
  return lines;
}
