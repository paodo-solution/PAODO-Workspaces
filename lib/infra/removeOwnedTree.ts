// Removes a tree the app owns, even where a tool left read-only directories (Go makes its module cache 0555).
import { chmod, lstat, readdir, rm } from "fs/promises";
import path from "path";

const isPermissionError = (err: unknown) =>
  ["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException | null)?.code ?? "");

/** rm -rf; on a permission error, restores the owner's write on every directory and tries once more. */
export async function removeOwnedTree(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    await restoreOwnerWrite(dir);
    await rm(dir, { recursive: true, force: true });
  }
}

// Real directories only: a symlink is never followed, so its target keeps its mode. The failed rm's other
// removals carry on after it rejects, so an entry may vanish under the walk, which is fine.
async function restoreOwnerWrite(dir: string): Promise<void> {
  try {
    if (!(await lstat(dir)).isDirectory()) return;
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await restoreOwnerWrite(path.join(dir, entry.name));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
