// Every drive_* tool resolves through resolveDriveDir: by id or case-insensitive name, scoped to the drives
// the calling workspace is connected to.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
// Type-only, so it is erased before vi.resetModules() and never pins a second copy of the store.
import type { Drive } from "./store";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "drivestore-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

// driveStore captures WORKSPACES_ROOT at module load, so point it at a clean temp dir and
// re-import for each test.
async function freshStore() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  process.env.WORKSPACES_ROOT = ROOT;
  vi.resetModules();
  return import("./store");
}

let store: typeof import("./store");

beforeEach(async () => {
  store = await freshStore();
});

afterEach(() => {
  vi.doUnmock("fs/promises");
});

describe("resolveDriveDir", () => {
  it("resolves a connected drive by its id", () => {
    const drive = store.createDrive("articles", "shared feed");
    store.connectDrive(drive.id, "ws1");
    const resolved = store.resolveDriveDir("ws1", drive.id);
    expect(resolved?.drive.id).toBe(drive.id);
    expect(resolved?.dir).toBe(store.driveContentDir(drive.id));
  });

  it("resolves a connected drive by name, case-insensitively", () => {
    const drive = store.createDrive("Articles");
    store.connectDrive(drive.id, "ws1");
    expect(store.resolveDriveDir("ws1", "articles")?.drive.id).toBe(drive.id);
    expect(store.resolveDriveDir("ws1", "ARTICLES")?.drive.id).toBe(drive.id);
  });

  it("returns null for a drive the workspace is not connected to", () => {
    const drive = store.createDrive("articles");
    store.connectDrive(drive.id, "ws1");
    expect(store.resolveDriveDir("ws2", drive.id)).toBeNull();
    expect(store.resolveDriveDir("ws2", "articles")).toBeNull();
  });

  it("returns null for an unknown id or name", () => {
    const drive = store.createDrive("articles");
    store.connectDrive(drive.id, "ws1");
    expect(store.resolveDriveDir("ws1", "nope")).toBeNull();
    expect(store.resolveDriveDir("ws1", "00000000-0000-0000-0000-000000000000")).toBeNull();
  });
});

// The chat names the drive a call ran on, so it resolves exactly as resolveDriveDir does.
describe("driveNamer", () => {
  it("names a connected drive from its id or any casing of its name", () => {
    const drive = store.createDrive("Supplier Invoices");
    store.connectDrive(drive.id, "ws1");
    const name = store.driveNamer("ws1");
    expect(name(drive.id)).toBe("Supplier Invoices");
    expect(name(` ${drive.id} `)).toBe("Supplier Invoices");
    expect(name("supplier invoices")).toBe("Supplier Invoices");
  });

  // Naming another workspace's drive would show its name in a chat whose call was refused.
  it("leaves a drive the workspace is not connected to as passed", () => {
    const drive = store.createDrive("Payroll");
    store.connectDrive(drive.id, "ws2");
    expect(store.driveNamer("ws1")(drive.id)).toBe(drive.id);
    expect(store.driveNamer("ws1")("nope")).toBe("nope");
  });

  it("reads the drives once, on first use", () => {
    const drive = store.createDrive("articles");
    store.connectDrive(drive.id, "ws1");
    const read = vi.spyOn(fs, "readFileSync");
    try {
      const name = store.driveNamer("ws1");
      expect(read).not.toHaveBeenCalled();
      name(drive.id);
      const reads = read.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      name("articles");
      name("nope");
      expect(read).toHaveBeenCalledTimes(reads);
    } finally {
      read.mockRestore();
    }
  });
});

describe("formatDriveLine", () => {
  it("renders name, id, access and description", () => {
    const drive = store.createDrive("articles", "shared feed");
    expect(store.formatDriveLine(drive)).toBe(`- articles (id: ${drive.id}, read-only) — shared feed`);
  });

  it("omits the em dash when there is no description", () => {
    const drive = store.createDrive("scratch", undefined, true);
    expect(store.formatDriveLine(drive)).toBe(`- scratch (id: ${drive.id}, writable)`);
  });

  // A description saved before the 500-character cap still reaches every connected agent's prompt.
  it("cuts a description longer than the cap", () => {
    const drive: Drive = { id: "d1", name: "old", description: "x".repeat(600), createdAt: "2026-01-01T00:00:00Z" };
    expect(store.formatDriveLine(drive)).toBe(`- old (id: d1, read-only) — ${"x".repeat(500)}…`);
  });
});

// Absent means read-only, so every drive created before the field existed is read-only for agents.
describe("drive access", () => {
  it("is read-only unless created or switched writable", () => {
    const legacy: Drive = { id: "d1", name: "legacy", createdAt: "2026-01-01T00:00:00Z" };
    expect(store.isDriveWritable(legacy)).toBe(false);
    const drive = store.createDrive("articles");
    expect(store.isDriveWritable(drive)).toBe(false);
    expect(store.isDriveWritable(store.createDrive("out", undefined, true))).toBe(true);
  });

  it("is switched both ways, and stored only when writable", () => {
    const drive = store.createDrive("articles");
    expect(store.updateDrive(drive.id, { writable: true })?.writable).toBe(true);
    expect(store.isDriveWritable(store.getDrive(drive.id)!)).toBe(true);
    store.updateDrive(drive.id, { writable: false });
    expect(store.getDrive(drive.id)).not.toHaveProperty("writable");
  });
});

// Enforced in the store, which holds the list to compare; name lookup in resolveDriveDir is case-insensitive,
// which is why the rule exists.
describe("drive name uniqueness", () => {
  const conflict = expect.objectContaining({ name: "DriveNameError", code: "DRIVE_NAME_CONFLICT" });

  it("refuses a second drive with an equivalent name", () => {
    store.createDrive("Articles");
    expect(() => store.createDrive("articles")).toThrowError(conflict);
    expect(() => store.createDrive("  ARTICLES  ")).toThrowError(conflict);
  });

  it("leaves no content directory behind for a refused name", () => {
    const first = store.createDrive("articles");
    expect(() => store.createDrive("Articles")).toThrowError(conflict);
    // The conflict is checked before mkdir, so the only drive directory is the one that took.
    expect(fs.readdirSync(path.join(ROOT, ".drives"))).toEqual([first.id]);
    expect(store.listDrives()).toHaveLength(1);
  });

  it("refuses renaming a drive onto another drive's name", () => {
    store.createDrive("articles");
    const scratch = store.createDrive("scratch");
    expect(() => store.updateDrive(scratch.id, { name: "Articles" })).toThrowError(conflict);
    expect(store.getDrive(scratch.id)?.name).toBe("scratch");
  });

  // Without the exceptId, re-sending a drive's current name (which is what a UI form submitting every
  // field does) would collide with the drive itself.
  it("allows a drive to be renamed to its own name", () => {
    const drive = store.createDrive("Articles");
    expect(store.updateDrive(drive.id, { name: "articles" })?.name).toBe("articles");
  });

  it("frees a name once the drive holding it is deleted", async () => {
    const drive = store.createDrive("articles");
    await store.deleteDrive(drive.id);
    expect(store.createDrive("articles").name).toBe("articles");
  });
});

describe("drive deletion", () => {
  it("removes content and connections before removing the registry entry", async () => {
    const drive = store.createDrive("articles");
    const contentFile = path.join(store.driveContentDir(drive.id), "private.txt");
    fs.writeFileSync(contentFile, "sensitive");
    store.connectDrive(drive.id, "ws1");

    await expect(store.deleteDrive(drive.id)).resolves.toBe(true);

    expect(fs.existsSync(store.driveContentDir(drive.id))).toBe(false);
    expect(store.listConnections()).toEqual([]);
    expect(store.getDrive(drive.id)).toBeUndefined();
  });

  // What a cage can leave behind: a copied read-only tree (a Go module cache), and a folder set to 000.
  it("removes content an agent locked against its owner", async () => {
    const drive = store.createDrive("articles");
    const dir = store.driveContentDir(drive.id);
    fs.mkdirSync(path.join(dir, "readonly/sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "readonly/sub/f.txt"), "x");
    fs.chmodSync(path.join(dir, "readonly/sub"), 0o555);
    fs.chmodSync(path.join(dir, "readonly"), 0o555);
    fs.mkdirSync(path.join(dir, "locked"));
    fs.writeFileSync(path.join(dir, "locked/g.txt"), "y");
    fs.chmodSync(path.join(dir, "locked"), 0o000);

    await expect(store.deleteDrive(drive.id)).resolves.toBe(true);

    expect(fs.existsSync(dir)).toBe(false);
    expect(store.getDrive(drive.id)).toBeUndefined();
  });

  it("keeps the drive registered when content deletion fails, then permits a retry", async () => {
    const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    const failure = new Error("filesystem unavailable");
    const removeContent = vi.fn(actual.rm).mockRejectedValueOnce(failure);
    vi.doMock("fs/promises", () => ({ ...actual, rm: removeContent }));
    store = await freshStore();

    const drive = store.createDrive("articles");
    store.connectDrive(drive.id, "ws1");

    await expect(store.deleteDrive(drive.id)).rejects.toBe(failure);
    expect(store.getDrive(drive.id)).toEqual(drive);
    // The connections outlive a failed rm on purpose: they are the only record of what was linked
    // here, so spending them before the step that can fail would lose it for good.
    expect(store.listConnections()).toHaveLength(1);
    expect(fs.existsSync(store.driveContentDir(drive.id))).toBe(true);

    await expect(store.deleteDrive(drive.id)).resolves.toBe(true);
    expect(store.getDrive(drive.id)).toBeUndefined();
    expect(store.listConnections()).toEqual([]);
    expect(fs.existsSync(store.driveContentDir(drive.id))).toBe(false);
  });

  it("keeps the drive registered when connection cleanup fails, then permits a retry", async () => {
    const drive = store.createDrive("articles");
    const connectionsFile = path.join(ROOT, ".drive-connections.json");
    // A directory at the registry path makes the atomic rename fail deterministically.
    fs.mkdirSync(connectionsFile);

    await expect(store.deleteDrive(drive.id)).rejects.toThrow();
    // Content is already gone by this point — it is removed first — and the registry entry is what
    // makes that recoverable, because the same call run again finishes the steps that did not.
    expect(store.getDrive(drive.id)).toEqual(drive);

    fs.rmSync(connectionsFile, { recursive: true, force: true });
    await expect(store.deleteDrive(drive.id)).resolves.toBe(true);
    expect(store.getDrive(drive.id)).toBeUndefined();
  });

  // The one point deleteDrive yields. A drive created while rm ran is absent from any snapshot taken
  // before it, so a filtered copy of that snapshot would erase the new drive on the way out.
  it("does not erase a drive created while its content was being removed", async () => {
    const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    let concurrent: Drive | undefined;
    vi.doMock("fs/promises", () => ({
      ...actual,
      rm: vi.fn(async (...args: Parameters<typeof actual.rm>) => {
        concurrent ??= store.createDrive("created-mid-delete");
        return actual.rm(...args);
      }),
    }));
    store = await freshStore();

    const doomed = store.createDrive("doomed");
    await expect(store.deleteDrive(doomed.id)).resolves.toBe(true);

    expect(store.getDrive(doomed.id)).toBeUndefined();
    expect(store.getDrive(concurrent!.id)).toEqual(concurrent);
  });
});

describe("drive connection persistence", () => {
  it("surfaces a connection registry write failure", () => {
    const drive = store.createDrive("articles");
    // A directory at the registry path makes atomic rename fail deterministically without mocking
    // the persistence layer, exercising the same error boundary production uses.
    fs.mkdirSync(path.join(ROOT, ".drive-connections.json"));

    expect(() => store.connectDrive(drive.id, "ws1")).toThrow();
  });
});
