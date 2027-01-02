// Tar transfers of a file, directory or root. The archive has one virtual root, `payload`, mapped to the
// destination; only regular files and dirs (0755/0644) are accepted.

import fs from "fs/promises";
import { createReadStream, createWriteStream } from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import tar, { type ExtractEvents } from "tar-stream";
import { AppError } from "@/lib/errors/appError";
import { readTransferEntries } from "@/lib/files/entries";
import { Fanout, MAX_CONCURRENT_WALKS, openFileLimiter, settleAll, type Semaphore } from "@/lib/files/fdLimit";
import { ignoreRuleFor } from "@/lib/files/ignore";
import {
  RootedFsError,
  adoptFile,
  ensureDir,
  openDir,
  readFile,
  statEntry,
  withDir,
  type RootedDir,
} from "@/lib/files/rootedFs";
import { MAX_TRANSFER_BYTES, MAX_TRANSFER_ENTRIES, MAX_UPLOAD_BYTES } from "@/lib/uploads/limits";
import { checkFreeSpace, RESERVED_FREE_BYTES } from "@/lib/infra/storage/diskSpace";
import { fileSystemAppError, fileSystemCall } from "./errors";
import { requireDirPath, requireEntryPath } from "./paths";

export const TRANSFER_MEDIA_TYPE = "application/x-tar";
const PAYLOAD = "payload";

type TransferFile = {
  type: "file";
  /** Path inside the payload, "" when the payload is this one file. */
  relPath: string;
  /** Where the bytes are: a root and a path relative to it, opened only when streamed. */
  rootDir: string;
  entryPath: string;
  size: number;
  executable: boolean;
};

type TransferDirectory = {
  type: "directory";
  relPath: string;
};

type TransferItem = TransferFile | TransferDirectory;

export interface PutTransferReceipt {
  created: string[];
  overwritten: string[];
  ignored: string[];
}

/** The destination as a transfer would leave it, before anything is applied. */
export interface TransferPreview {
  /** One file, or null when there is none. */
  read(relPath: string): Promise<Buffer | null>;
  /** The whole tree, into a folder that does not exist yet. */
  copyTo(dir: string): Promise<void>;
}

/** Refuses a transfer by throwing. `folder` is where a folder lands, "" for the root, and absent for one file. */
export type TransferCheck = (after: TransferPreview, folder?: string) => Promise<void>;

export class TransferApplyError extends Error {
  constructor(
    readonly receipt: PutTransferReceipt,
    readonly operationError: unknown,
  ) {
    super("transfer could not be fully applied");
    this.name = "TransferApplyError";
  }
}

function unsupported(relPath: string): AppError {
  return new AppError("INVALID_REQUEST", `${relPath || "The selected entry"} has an unsupported file type`, {
    field: "path",
  });
}

// A directory's own files come right after it, so the stream can read them all through one descriptor.
async function collectDirectory(
  rootDir: string,
  dir: RootedDir,
  relPath: string,
  limits: { sem: Semaphore; fanout: Fanout },
): Promise<TransferItem[]> {
  const entries = await fileSystemCall(relPath || "The root", () => readTransferEntries(dir, limits.sem), "read");
  const childRel = (name: string) => (relPath === "" ? name : path.posix.join(relPath, name));
  const files = entries.filter((entry) => !entry.isDirectory());
  for (const entry of files) if (!entry.isFile()) throw unsupported(childRel(entry.name));

  const fileItems = await settleAll(
    files.map(async (entry): Promise<TransferItem> => {
      const stat = await fileSystemCall(
        childRel(entry.name),
        () => limits.sem.run(() => dir.lstat(entry.name)),
        "read",
      );
      if (!stat.isFile()) throw unsupported(childRel(entry.name));
      return {
        type: "file",
        relPath: childRel(entry.name),
        rootDir,
        entryPath: dir.childRel(entry.name),
        size: stat.size,
        executable: (stat.mode & 0o111) !== 0,
      };
    }),
  );
  const subtrees = await limits.fanout.map(
    entries.filter((entry) => entry.isDirectory()),
    async (entry) => {
      const child = await fileSystemCall(childRel(entry.name), () => dir.openDir(entry.name), "read");
      try {
        return await collectDirectory(rootDir, child, childRel(entry.name), limits);
      } finally {
        await child.close();
      }
    },
  );
  return [{ type: "directory", relPath }, ...fileItems, ...subtrees.flat()];
}

/** Validate and collect a complete manifest before response headers are sent. */
export async function collectTransfer(rootDir: string, sourceValue: unknown): Promise<TransferItem[]> {
  const relPath = requireDirPath(sourceValue, "path");
  // lstat: a transfer must not turn a link into its target's bytes, wherever the link points.
  const stat = await fileSystemCall(relPath || "The root", () => statEntry(rootDir, relPath), "read");
  if (stat.isSymbolicLink()) throw unsupported(relPath);
  if (stat.isFile()) {
    return [
      {
        type: "file",
        relPath: "",
        rootDir,
        entryPath: relPath,
        size: stat.size,
        executable: (stat.mode & 0o111) !== 0,
      },
    ];
  }
  if (!stat.isDirectory()) throw unsupported(relPath);
  const limits = { sem: openFileLimiter(), fanout: new Fanout(MAX_CONCURRENT_WALKS) };
  return fileSystemCall(
    relPath || "The root",
    () => withDir(rootDir, relPath, (dir) => collectDirectory(rootDir, dir, "", limits)),
    "read",
  );
}

function tarName(relPath: string): string {
  return relPath === "" ? PAYLOAD : `${PAYLOAD}/${relPath}`;
}

function addHeader(pack: tar.Pack, item: TransferDirectory): Promise<void> {
  return new Promise((resolve, reject) => {
    pack.entry({ name: tarName(item.relPath), type: "directory", mode: 0o755 }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

function streamError(err: unknown, relPath: string): unknown {
  return err instanceof RootedFsError ? unsupported(relPath) : (fileSystemAppError(err, relPath, "read") ?? err);
}

// Opened only now, without following links: the entry was a regular file when collected, but the agent
// can swap it for a link before it is streamed. `parent` is pinned, so a swap above it changes nothing.
async function addFile(pack: tar.Pack, parent: RootedDir, item: TransferFile): Promise<void> {
  const handle = await parent.openFile(path.posix.basename(item.entryPath)).catch((err) => {
    throw streamError(err, item.relPath);
  });
  try {
    const target = pack.entry({
      name: tarName(item.relPath),
      type: "file",
      size: item.size,
      mode: item.executable ? 0o755 : 0o644,
    });
    // The raw descriptor: a FileHandle stream adds overhead per file, which adds up on large trees.
    await pipeline(createReadStream("", { fd: handle.fd, autoClose: false }), target);
  } finally {
    await handle.close();
  }
}

// Wrapped in a real Readable: tar-stream's streamx pack lacks readableHighWaterMark, so Readable.toWeb
// throws ERR_MISSING_OPTION on it.
export function packTransfer(items: TransferItem[]): Readable {
  const pack = tar.pack();
  void (async () => {
    // Siblings are consecutive, so each directory is walked to once rather than once per file.
    let parent = null as { relPath: string; dir: RootedDir } | null;
    try {
      for (const item of items) {
        if (item.type === "directory") {
          await addHeader(pack, item);
          continue;
        }
        const parentRel = path.posix.dirname(item.entryPath);
        const wanted = parentRel === "." ? "" : parentRel;
        if (parent?.relPath !== wanted) {
          await parent?.dir.close();
          parent = null;
          const dir: RootedDir = await openDir(item.rootDir, wanted).catch((err: unknown) => {
            throw streamError(err, item.relPath);
          });
          parent = { relPath: wanted, dir };
        }
        await addFile(pack, parent.dir, item);
      }
      pack.finalize();
    } catch (err) {
      pack.destroy(err as Error);
    } finally {
      await parent?.dir.close();
    }
  })();
  return Readable.from(pack);
}

interface StagedItem {
  type: "file" | "directory";
  relPath: string;
  hostPath: string;
}

interface StagedTransfer {
  sourceType: "file" | "directory";
  items: StagedItem[];
  ignored: string[];
}

function archivePath(name: string): string {
  if (name.includes("\\") || name.includes("\0") || name.startsWith("/")) {
    throw new AppError("INVALID_REQUEST", "The transfer contains an invalid entry path", { field: "archive" });
  }
  const normalized = path.posix.normalize(name).replace(/\/$/, "");
  if (normalized !== name.replace(/\/$/, "") || (normalized !== PAYLOAD && !normalized.startsWith(`${PAYLOAD}/`))) {
    throw new AppError("INVALID_REQUEST", "Every transfer entry must be contained by payload", {
      field: "archive",
    });
  }
  return normalized === PAYLOAD ? "" : normalized.slice(PAYLOAD.length + 1);
}

function ignoredTransferPath(relPath: string, isDirectory: boolean): boolean {
  if (relPath === "") return false; // the explicitly selected source itself always travels
  const segments = relPath.split("/");
  const directorySegments = isDirectory ? segments : segments.slice(0, -1);
  if (directorySegments.some((segment) => ignoreRuleFor(segment, true) !== undefined)) return true;
  return !isDirectory && ignoreRuleFor(segments[segments.length - 1], false) !== undefined;
}

// One archive entry's body: a streamx Readable, not a node:stream one (tar-stream ships its own types).
type TarEntryStream = ExtractEvents["entry"][1];

async function drain(stream: TarEntryStream): Promise<void> {
  stream.resume();
  await new Promise<void>((resolve, reject) => {
    stream.once("end", resolve);
    stream.once("error", reject);
  });
}

async function extractToStage(body: Readable, stageDir: string): Promise<StagedTransfer> {
  const extract = tar.extract();
  const items: StagedItem[] = [];
  const ignored: string[] = [];
  const seen = new Set<string>();
  let sourceType: "file" | "directory" | undefined;
  // Aggregate cost of this one request. Checked as each header arrives, so an over-large transfer is
  // refused while it is still being read rather than after its bytes are on disk.
  let entryCount = 0;
  let totalBytes = 0;

  const completed = new Promise<void>((resolve, reject) => {
    extract.on("entry", (header, stream, next) => {
      // A refused entry is destroyed with the extract; its error reaches the caller through extract's.
      stream.on("error", () => {});
      void (async () => {
        const relPath = archivePath(header.name);

        entryCount += 1;
        if (entryCount > MAX_TRANSFER_ENTRIES) {
          throw new AppError("TRANSFER_TOO_LARGE", "The transfer contains too many entries", {
            field: "archive",
            limitEntries: MAX_TRANSFER_ENTRIES,
          });
        }
        totalBytes += header.size ?? 0;
        if (totalBytes > MAX_TRANSFER_BYTES) {
          throw new AppError("TRANSFER_TOO_LARGE", "The transfer is over the total size limit", {
            field: "archive",
            limitBytes: MAX_TRANSFER_BYTES,
          });
        }

        if (seen.has(relPath)) {
          throw new AppError("INVALID_REQUEST", `The transfer contains the duplicate entry ${header.name}`, {
            field: "archive",
          });
        }
        seen.add(relPath);

        if (header.type !== "file" && header.type !== "directory") throw unsupported(header.name);
        if (relPath === "") {
          sourceType = header.type;
        } else if (sourceType !== "directory") {
          throw new AppError("INVALID_REQUEST", "A file payload cannot contain child entries", { field: "archive" });
        }

        const isDirectory = header.type === "directory";
        if (ignoredTransferPath(relPath, isDirectory)) {
          ignored.push(relPath);
          await drain(stream);
          return;
        }

        const stagedPath = relPath === "" ? path.join(stageDir, PAYLOAD) : path.join(stageDir, PAYLOAD, relPath);
        if (isDirectory) {
          await fs.mkdir(stagedPath, { recursive: true, mode: 0o755 });
          await drain(stream);
          items.push({ type: "directory", relPath, hostPath: stagedPath });
          return;
        }

        const size = header.size ?? 0;
        if (size > MAX_UPLOAD_BYTES) {
          throw new AppError("FILE_TOO_LARGE", `${relPath || "The transferred file"} is over the per-file limit`, {
            field: "archive",
            limitBytes: MAX_UPLOAD_BYTES,
          });
        }
        const space = await checkFreeSpace(stageDir, size, RESERVED_FREE_BYTES);
        if (!space.ok) throw new AppError("STORAGE_EXHAUSTED", "Not enough free disk space to accept this transfer");
        await fs.mkdir(path.dirname(stagedPath), { recursive: true });
        const mode = (header.mode ?? 0) & 0o111 ? 0o755 : 0o644;
        await pipeline(stream, createWriteStream(stagedPath, { flags: "wx", mode }));
        // Creation mode is filtered through the process umask; chmod makes the promised normalized
        // mode exact before the staged inode is renamed into the workspace.
        await fs.chmod(stagedPath, mode);
        items.push({ type: "file", relPath, hostPath: stagedPath });
      })()
        .then(() => next())
        .catch((err) => extract.destroy(err as Error));
    });
    body.once("error", reject);
    extract.once("finish", resolve);
    extract.once("error", reject);
  });

  body.pipe(extract);
  await completed;
  if (!sourceType || !seen.has("")) {
    throw new AppError("INVALID_REQUEST", "The transfer must contain one payload entry", { field: "archive" });
  }
  return { sourceType, items, ignored };
}

type ExistingType = "file" | "directory" | "symlink" | "unsupported" | "missing";

async function existingType(rootDir: string, relPath: string): Promise<ExistingType> {
  try {
    const stat = await statEntry(rootDir, relPath);
    if (stat.isFile()) return "file";
    if (stat.isDirectory()) return "directory";
    return stat.isSymbolicLink() ? "symlink" : "unsupported";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    // A link somewhere above the entry: the same answer as a link at the entry itself.
    if (code === "ELOOP") return "symlink";
    throw err;
  }
}

/** The tree as deleting one entry would leave it. Throws when there is no such entry. */
export async function previewRemoval(rootDir: string, removed: string): Promise<TransferPreview> {
  await fileSystemCall(removed, () => statEntry(rootDir, removed));
  const root = await fs.realpath(rootDir);
  const isRemoved = (relPath: string) => relPath === removed || relPath.startsWith(`${removed}/`);
  return {
    read: async (relPath) => {
      if (isRemoved(relPath)) return null;
      if ((await fileSystemCall(relPath, () => existingType(rootDir, relPath), "read")) !== "file") return null;
      return fileSystemCall(relPath, () => readFile(rootDir, relPath), "read");
    },
    copyTo: (dir) =>
      fs.cp(root, dir, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) => !isRemoved(path.relative(root, source)),
      }),
  };
}

function targetPath(sourceType: "file" | "directory", dest: string, relPath: string): string {
  if (sourceType === "file") return dest;
  if (dest === "") return relPath;
  return relPath === "" ? dest : path.posix.join(dest, relPath);
}

// Stages and validates the whole body, preflights conflicts, then merges. A failed merge carries the
// applied subset so the route can snapshot and report it.
export async function putTransfer(
  rootDir: string,
  destValue: unknown,
  body: Readable,
  options: { beforeApply?: () => Promise<void>; check?: TransferCheck } = {},
): Promise<PutTransferReceipt> {
  const root = await fs.realpath(rootDir);
  const stageDir = await fs.mkdtemp(path.join(path.dirname(root), ".paodo-transfer-"));
  const receipt: PutTransferReceipt = { created: [], overwritten: [], ignored: [] };
  try {
    const staged = await extractToStage(body, stageDir);
    const dest = staged.sourceType === "file" ? requireEntryPath(destValue, "dest") : requireDirPath(destValue, "dest");
    receipt.ignored = staged.ignored.map((relPath) => targetPath(staged.sourceType, dest, relPath));

    const planned: Array<StagedItem & { targetRel: string; existed: boolean }> = [];
    for (const item of staged.items) {
      const targetRel = targetPath(staged.sourceType, dest, item.relPath);
      // The root directory marker carries the source kind but needs no filesystem operation.
      if (targetRel === "" && item.type === "directory") continue;
      const type = await fileSystemCall(targetRel, () => existingType(rootDir, targetRel));
      // Same symlink rule as collectTransfer: otherwise pushing onto a link would overwrite its unnamed target.
      // Refused in preflight, so nothing is touched.
      if (type === "symlink") {
        throw new AppError("CONFLICT", `${targetRel} resolves through a symbolic link`, { field: "dest" });
      }
      if (type === "unsupported" || (type !== "missing" && type !== item.type)) {
        throw new AppError("CONFLICT", `${targetRel} conflicts with an existing ${type} entry`, { field: "dest" });
      }
      planned.push({ ...item, targetRel, existed: type !== "missing" });
    }

    planned.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.targetRel.split("/").length - b.targetRel.split("/").length;
    });

    const after: TransferPreview = {
      read: async (relPath) => {
        const sent = planned.find((item) => item.type === "file" && item.targetRel === relPath);
        if (sent) return fs.readFile(sent.hostPath);
        if ((await fileSystemCall(relPath, () => existingType(rootDir, relPath), "read")) !== "file") return null;
        return fileSystemCall(relPath, () => readFile(rootDir, relPath), "read");
      },
      // Links are copied as links. The preflight above refused every path that goes through one.
      copyTo: async (dir) => {
        await fs.cp(root, dir, { recursive: true, verbatimSymlinks: true });
        for (const item of planned) {
          const target = path.join(dir, item.targetRel);
          await fs.mkdir(item.type === "directory" ? target : path.dirname(target), { recursive: true });
          if (item.type === "file") await fs.copyFile(item.hostPath, target);
        }
      },
    };
    await options.check?.(after, staged.sourceType === "directory" ? dest : undefined);
    await options.beforeApply?.();

    try {
      for (const item of planned) {
        if (item.type === "directory") {
          if (!item.existed) {
            await fileSystemCall(item.targetRel, () => ensureDir(rootDir, item.targetRel));
            receipt.created.push(item.targetRel);
          }
          continue;
        }
        await fileSystemCall(item.targetRel, () => adoptFile(rootDir, item.targetRel, item.hostPath));
        (item.existed ? receipt.overwritten : receipt.created).push(item.targetRel);
      }
    } catch (err) {
      throw new TransferApplyError(receipt, err);
    }

    return receipt;
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
}

/** Public classification for a failure that occurred after some staged entries were applied. */
export function transferApplyAppError(error: TransferApplyError): AppError | null {
  if (error.operationError instanceof AppError) return error.operationError;
  const last = error.receipt.overwritten.at(-1) ?? error.receipt.created.at(-1) ?? "The transfer destination";
  return fileSystemAppError(error.operationError, last);
}
