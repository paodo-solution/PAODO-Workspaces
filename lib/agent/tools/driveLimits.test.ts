// drive_download and drive_upload copy host-side, so their reads land in the app's heap with no ceiling above
// them. Each test pins that the read is bounded, and the refusal says so rather than passing a partial file as whole.
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { MAX_DRIVE_TRANSFER_BYTES } from "@/lib/infra/limits";

const requireFreeSpace = vi.hoisted(() => vi.fn());
vi.mock("@/lib/infra/storage/diskSpace", () => ({ requireFreeSpace }));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "drivelimits-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

// driveStore captures WORKSPACES_ROOT at module load, so point it at a clean temp dir and re-import
// the store (and the tools that depend on it) for each test.
async function freshModules() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  process.env.WORKSPACES_ROOT = ROOT;
  vi.resetModules();
  const store = await import("@/lib/drives/store");
  const { DriveDownloadTool } = await import("./driveDownload");
  const { DriveUploadTool } = await import("./driveUpload");
  return { store, DriveDownloadTool, DriveUploadTool };
}

type Mods = Awaited<ReturnType<typeof freshModules>>;
let mods: Mods;

beforeEach(async () => {
  requireFreeSpace.mockReset();
  requireFreeSpace.mockResolvedValue(null);
  mods = await freshModules();
});

/** Connect a writable drive to ws1, so drive_upload accepts it, and return its content dir. */
function seedDrive(name: string): string {
  const drive = mods.store.createDrive(name, undefined, true);
  mods.store.connectDrive(drive.id, "ws1");
  return mods.store.driveContentDir(drive.id);
}

// A file of `size` bytes that costs no disk: truncate leaves a hole, and every ceiling here is
// checked against the size stat reports. Without this the transfer tests would each write 50MB.
function sparseFile(absPath: string, size: number): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.closeSync(fs.openSync(absPath, "w"));
  fs.truncateSync(absPath, size);
}

describe("drive transfer ceiling", () => {
  it("drive_download refuses an oversized file without writing it", async () => {
    const dir = seedDrive("data");
    sparseFile(path.join(dir, "big.bin"), MAX_DRIVE_TRANSFER_BYTES + 1);
    const workspaceDir = path.join(ROOT, "ws1");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "data",
      path: "big.bin",
    });

    expect(result).toMatch(/^Error:/);
    expect(result).toContain("100.0MB");
    // A partial or zero-length file at the dest would be worse than the refusal: the agent would find
    // a file where it expected one and read it as complete.
    expect(fs.existsSync(path.join(workspaceDir, "downloads/data/big.bin"))).toBe(false);
  });

  it("drive_upload refuses an oversized file without creating the destination", async () => {
    const dir = seedDrive("data");
    const workspaceDir = path.join(ROOT, "ws1-files");
    sparseFile(path.join(workspaceDir, "big.bin"), MAX_DRIVE_TRANSFER_BYTES + 1);

    const result = await new mods.DriveUploadTool("ws1", workspaceDir).invoke({
      source_path: "big.bin",
      drive_name: "data",
      dest_path: "big.bin",
    });

    expect(result).toMatch(/^Error:/);
    // A half-written or zero-length file in the drive would be worse than the refusal: the next
    // agent would find a file at the path it expected and read it as complete.
    expect(fs.existsSync(path.join(dir, "big.bin"))).toBe(false);
  });

  it("transfers a file under the ceiling unchanged", async () => {
    const dir = seedDrive("data");
    const workspaceDir = path.join(ROOT, "ws1-files");
    const bytes = Buffer.from([0x00, 0xff, 0x41, 0x00]);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "small.bin"), bytes);

    const result = await new mods.DriveUploadTool("ws1", workspaceDir).invoke({
      source_path: "small.bin",
      drive_name: "data",
    });

    expect(result).toContain("(4 bytes)");
    expect(fs.readFileSync(path.join(dir, "small.bin")).equals(bytes)).toBe(true);
  });

  it("drive_download refuses to write and reports error when workspace is out of disk space", async () => {
    requireFreeSpace.mockResolvedValue("Error: not enough free disk space to write this file.");
    const dir = seedDrive("data");
    const workspaceDir = path.join(ROOT, "ws1-files");
    const bytes = Buffer.from("test payload");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(dir, "test.bin"), bytes);

    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "data",
      path: "test.bin",
    });

    expect(result).toMatch(/^Error:/);
    expect(result).toContain("not enough free disk space");
    expect(fs.existsSync(path.join(workspaceDir, "downloads/data/test.bin"))).toBe(false);
  });
});

describe("drive read bounding, beyond plain size", () => {
  it("refuses a file whose reported size understates it, rather than reading forever", async () => {
    // A character device stats 0 bytes and never ends; fs.readFile would have eaten the heap. The bound catches
    // it because more arrived than stat promised, as with a file still being written.
    const { readHandleBounded } = await import("../driveAccess");
    const handle = await fs.promises.open("/dev/zero", "r");
    try {
      const result = await readHandleBounded(handle, "endless", 1024, { missing: "", isDirectory: "", advice: "" });
      expect(result).toContain("changed while being read");
    } finally {
      await handle.close();
    }
  });

  it("never opens a device a drive link points at", async () => {
    const dir = seedDrive("notes");
    fs.symlinkSync("/dev/zero", path.join(dir, "endless"));
    const workspaceDir = path.join(ROOT, "ws1");
    fs.mkdirSync(workspaceDir, { recursive: true });

    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "notes",
      path: "endless",
    });

    expect(result).toBe("Error: symbolic link not followed: endless");
  });

  it("still reports a missing file as missing", async () => {
    seedDrive("notes");
    const workspaceDir = path.join(ROOT, "ws1");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "notes",
      path: "nope.txt",
    });
    expect(result).toBe('Error: path not found in drive "notes"');
  });
});
