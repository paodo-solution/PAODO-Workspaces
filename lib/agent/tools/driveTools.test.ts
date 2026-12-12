// Binary fidelity: drive_upload and drive_download read and write raw bytes host-side, so binary
// files (SQLite, images) survive a round-trip. Also link safety and drive_upload's read-only refusal.
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "drivetools-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

// driveStore captures WORKSPACES_ROOT at module load, so point it at a clean temp dir and
// re-import the store (and the tools that depend on it) for each test.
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

// A workspace dir the download tool can write into. It must exist, since the containment check
// realpaths the root before resolving the (not-yet-created) destination under it.
function seedWorkspace(): string {
  const workspaceDir = path.join(ROOT, "ws1");
  fs.mkdirSync(workspaceDir, { recursive: true });
  return workspaceDir;
}

type Mods = Awaited<ReturnType<typeof freshModules>>;
let mods: Mods;

beforeEach(async () => {
  mods = await freshModules();
});

// Create a connected, writable drive and write a file into its content dir, returning the drive.
function seedDrive(name: string, file: string, bytes: Buffer) {
  const drive = mods.store.createDrive(name, undefined, true);
  mods.store.connectDrive(drive.id, "ws1");
  const abs = path.join(mods.store.driveContentDir(drive.id), file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
  return drive;
}

describe("drive_download binary fidelity", () => {
  it("writes bytes host-side into the workspace without corruption", async () => {
    // Bytes that UTF-8 decoding would have destroyed: null, high bytes, a SQLite-ish header.
    const original = Buffer.concat([
      Buffer.from("SQLite format 3 ", "binary"),
      Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80, 0x00, 0x7f]),
    ]);
    seedDrive("dbdrive", "data.db", original);
    const workspaceDir = seedWorkspace();

    const tool = new mods.DriveDownloadTool("ws1", workspaceDir);
    const result = await tool.invoke({ drive_name: "dbdrive", path: "data.db" });

    const written = fs.readFileSync(path.join(workspaceDir, "downloads/dbdrive/data.db"));
    expect(written.equals(original)).toBe(true);
    expect(result).toContain("Downloaded");
    expect(result).toContain("to downloads/dbdrive/data.db");
  });

  it("reports the size in bytes, not chars", async () => {
    seedDrive("dbdrive", "data.db", Buffer.from([0x00, 0x01, 0x02]));
    const tool = new mods.DriveDownloadTool("ws1", seedWorkspace());
    const result = await tool.invoke({ drive_name: "dbdrive", path: "data.db" });
    expect(result).toContain("(3 bytes)");
    expect(result).not.toContain("chars");
  });
});

// The agent controls downloads/, so it can aim the app's write anywhere the app can write.
describe("drive_download symlink safety", () => {
  it("refuses a destination that runs through a symlinked downloads folder", async () => {
    seedDrive("data", "report.txt", Buffer.from("from the drive"));
    const workspaceDir = seedWorkspace();
    const outsideDir = path.join(ROOT, "download_target");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(workspaceDir, "downloads"));

    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "data",
      path: "report.txt",
    });

    expect(result).toBe("Error: download destination escapes the workspace: downloads/data/report.txt");
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });

  it("replaces a symlink planted at the destination instead of writing through it", async () => {
    seedDrive("data", "report.txt", Buffer.from("from the drive"));
    const workspaceDir = seedWorkspace();
    const victim = path.join(ROOT, "victim.txt");
    fs.writeFileSync(victim, "ORIGINAL");
    fs.mkdirSync(path.join(workspaceDir, "downloads/data"), { recursive: true });
    fs.symlinkSync(victim, path.join(workspaceDir, "downloads/data/report.txt"));

    const result = await new mods.DriveDownloadTool("ws1", workspaceDir).invoke({
      drive_name: "data",
      path: "report.txt",
    });

    expect(result).toContain("Downloaded");
    expect(fs.readFileSync(victim, "utf8")).toBe("ORIGINAL");
    expect(fs.lstatSync(path.join(workspaceDir, "downloads/data/report.txt")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(workspaceDir, "downloads/data/report.txt"), "utf8")).toBe("from the drive");
  });
});

// An agent can plant one through drive_terminal on a writable drive, and a restored drive could hold one.
describe("a symlink inside a drive", () => {
  function seedLinkedDrive() {
    const drive = seedDrive("data", "real.txt", Buffer.from("real"));
    const driveDir = mods.store.driveContentDir(drive.id);
    const outsideDir = path.join(ROOT, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "SECRET");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(driveDir, "link.txt"));
    fs.symlinkSync(outsideDir, path.join(driveDir, "linkdir"));
    return { driveDir, outsideDir, secret: path.join(outsideDir, "secret.txt") };
  }

  it("is not copied into the workspace by drive_download", async () => {
    seedLinkedDrive();
    const workspaceDir = seedWorkspace();
    const tool = new mods.DriveDownloadTool("ws1", workspaceDir);
    expect(await tool.invoke({ drive_name: "data", path: "link.txt" })).toBe(
      "Error: symbolic link not followed: link.txt",
    );
    expect(await tool.invoke({ drive_name: "data", path: "linkdir" })).toBe(
      "Error: symbolic link not followed: linkdir",
    );
    expect(fs.existsSync(path.join(workspaceDir, "downloads"))).toBe(false);
  });

  it("is replaced, not written through, by drive_upload, and a linked folder is refused", async () => {
    const { driveDir, outsideDir, secret } = seedLinkedDrive();
    const workspaceDir = seedWorkspace();
    fs.writeFileSync(path.join(workspaceDir, "new.txt"), "from the workspace");
    const tool = new mods.DriveUploadTool("ws1", workspaceDir);

    const replaced = await tool.invoke({ source_path: "new.txt", drive_name: "data", dest_path: "link.txt" });
    expect(replaced).toContain("Uploaded");
    expect(fs.readFileSync(secret, "utf8")).toBe("SECRET");
    expect(fs.lstatSync(path.join(driveDir, "link.txt")).isSymbolicLink()).toBe(false);

    const refused = await tool.invoke({ source_path: "new.txt", drive_name: "data", dest_path: "linkdir/new.txt" });
    expect(refused).toBe("Error: destination runs through a symbolic link: linkdir/new.txt");
    expect(fs.readdirSync(outsideDir)).toEqual(["secret.txt"]);
  });
});

describe("drive_upload on a read-only drive", () => {
  it("refuses before copying anything, file or folder", async () => {
    const drive = mods.store.createDrive("reference");
    mods.store.connectDrive(drive.id, "ws1");
    const workspaceDir = seedWorkspace();
    fs.writeFileSync(path.join(workspaceDir, "notes.txt"), "hello");
    fs.mkdirSync(path.join(workspaceDir, "out"));
    fs.writeFileSync(path.join(workspaceDir, "out", "a.txt"), "a");
    const tool = new mods.DriveUploadTool("ws1", workspaceDir);

    const refusal = 'Error: drive "reference" is read-only for agents; nothing was uploaded.';
    expect(await tool.invoke({ source_path: "notes.txt", drive_name: "reference" })).toBe(refusal);
    expect(await tool.invoke({ source_path: "out", drive_name: "reference" })).toBe(refusal);
    expect(fs.readdirSync(mods.store.driveContentDir(drive.id))).toEqual([]);
  });

  // The tool set is built at run start; the access is read again on every call.
  it("follows a switch made after the tool was built", async () => {
    const drive = mods.store.createDrive("reference", undefined, true);
    mods.store.connectDrive(drive.id, "ws1");
    const workspaceDir = seedWorkspace();
    fs.writeFileSync(path.join(workspaceDir, "notes.txt"), "hello");
    const tool = new mods.DriveUploadTool("ws1", workspaceDir);

    mods.store.updateDrive(drive.id, { writable: false });
    expect(await tool.invoke({ source_path: "notes.txt", drive_name: "reference" })).toContain("read-only");
    mods.store.updateDrive(drive.id, { writable: true });
    expect(await tool.invoke({ source_path: "notes.txt", drive_name: "reference" })).toContain("Uploaded");
  });
});

describe("drive_upload workspace containment and symlink safety", () => {
  it("uploads a regular file inside the workspace", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);
    fs.writeFileSync(path.join(workspaceDir, "regular.txt"), "regular content");

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "regular.txt", drive_name: "data" });

    expect(result).toContain("Uploaded");
    expect(result).toContain('regular.txt in drive "data"');
    expect(fs.readFileSync(path.join(driveDir, "regular.txt"), "utf-8")).toBe("regular content");
  });

  it("refuses to upload a file symlink pointing outside the workspace", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const outsideFile = path.join(ROOT, "outside.txt");
    fs.writeFileSync(outsideFile, "outside secret");
    fs.symlinkSync(outsideFile, path.join(workspaceDir, "escaping.txt"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "escaping.txt", drive_name: "data" });

    expect(result).toBe("Error: symbolic link not followed: escaping.txt");
    expect(fs.existsSync(path.join(driveDir, "escaping.txt"))).toBe(false);
  });

  // One rule for every link: the app does not follow it, wherever it points.
  it("refuses a file symlink even when its target is inside the workspace", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    fs.writeFileSync(path.join(workspaceDir, "target.txt"), "target content");
    fs.symlinkSync(path.join(workspaceDir, "target.txt"), path.join(workspaceDir, "internal_link.txt"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "internal_link.txt", drive_name: "data" });

    expect(result).toBe("Error: symbolic link not followed: internal_link.txt");
    expect(fs.existsSync(path.join(driveDir, "internal_link.txt"))).toBe(false);
  });

  it("refuses a file reached through a symlinked directory", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const outsideDir = path.join(ROOT, "outside_reach");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret");
    fs.symlinkSync(outsideDir, path.join(workspaceDir, "via"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "via/secret.txt", drive_name: "data" });

    expect(result).toBe("Error: symbolic link not followed: via/secret.txt");
    expect(fs.existsSync(path.join(driveDir, "via"))).toBe(false);
  });

  it("uploads safe files from a directory and skips an escaping symlink", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const outsideFile = path.join(ROOT, "outside.txt");
    fs.writeFileSync(outsideFile, "outside secret");

    const folder = path.join(workspaceDir, "proj");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "safe.txt"), "safe content");
    fs.symlinkSync(outsideFile, path.join(folder, "leak.txt"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "proj", drive_name: "data" });

    expect(result).toContain("Uploaded 1 file");
    expect(result).toContain("Skipped 1: leak.txt (symbolic link not followed: proj/leak.txt)");
    expect(fs.readFileSync(path.join(driveDir, "proj/safe.txt"), "utf-8")).toBe("safe content");
    expect(fs.existsSync(path.join(driveDir, "proj/leak.txt"))).toBe(false);
  });

  it("uploads safe files from a directory and skips a nested directory symlink pointing outside", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const outsideDir = path.join(ROOT, "outside_dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "external.txt"), "external secret content");

    const folder = path.join(workspaceDir, "parent_folder");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "safe.txt"), "safe content");
    fs.symlinkSync(outsideDir, path.join(folder, "nested_dir_link"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "parent_folder", drive_name: "data" });

    expect(result).toContain("Uploaded 1 file");
    expect(result).toContain("Skipped 1: nested_dir_link (symbolic link not followed: parent_folder/nested_dir_link)");
    expect(fs.readFileSync(path.join(driveDir, "parent_folder/safe.txt"), "utf-8")).toBe("safe content");
    expect(fs.existsSync(path.join(driveDir, "parent_folder/nested_dir_link"))).toBe(false);
    expect(fs.existsSync(path.join(driveDir, "parent_folder/nested_dir_link/external.txt"))).toBe(false);
  });

  it("refuses a top-level symlink pointing to an external directory", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const outsideFolder = path.join(ROOT, "outside_folder");
    fs.mkdirSync(outsideFolder, { recursive: true });
    fs.writeFileSync(path.join(outsideFolder, "secret.txt"), "secret");
    fs.symlinkSync(outsideFolder, path.join(workspaceDir, "escaping_dir"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "escaping_dir", drive_name: "data" });

    expect(result).toBe("Error: symbolic link not followed: escaping_dir");
    expect(fs.existsSync(path.join(driveDir, "escaping_dir"))).toBe(false);
  });

  it("skips a self-referencing symlink in a folder and uploads the rest", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    const driveDir = mods.store.driveContentDir(mods.store.getDrivesForWorkspace("ws1")[0].id);

    const folder = path.join(workspaceDir, "proj");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "a.txt"), "a");
    fs.symlinkSync("loop.txt", path.join(folder, "loop.txt"));
    fs.writeFileSync(path.join(folder, "z.txt"), "z");

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "proj", drive_name: "data" });

    expect(result).toContain("Uploaded 2 files");
    expect(result).toContain("Skipped 1: loop.txt (symbolic link not followed: proj/loop.txt)");
    expect(result).not.toContain(workspaceDir);
    expect(fs.readFileSync(path.join(driveDir, "proj/a.txt"), "utf-8")).toBe("a");
    expect(fs.readFileSync(path.join(driveDir, "proj/z.txt"), "utf-8")).toBe("z");
  });

  it("returns an error instead of throwing for a top-level self-referencing symlink", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();
    fs.symlinkSync("loop.txt", path.join(workspaceDir, "loop.txt"));

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "loop.txt", drive_name: "data" });

    expect(result).toBe("Error: symbolic link not followed: loop.txt");
  });

  it("retains the existing error behavior for a missing file", async () => {
    seedDrive("data", "seed.txt", Buffer.from("seed"));
    const workspaceDir = seedWorkspace();

    const tool = new mods.DriveUploadTool("ws1", workspaceDir);
    const result = await tool.invoke({ source_path: "missing.txt", drive_name: "data" });

    expect(result).toBe("Error: workspace path not found: missing.txt");
  });
});
