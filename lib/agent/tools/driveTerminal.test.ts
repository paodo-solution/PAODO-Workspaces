// What the agent reads back from drive_terminal, the mounts each mode asks for, and that each call takes the
// drive's access from the registry as it is now. The cage itself is faked; driveSandbox.test.ts pins its flags.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { DriveCageResult, IDriveSandbox } from "@/lib/infra/docker/driveSandbox";
import { MAX_INLINE_BYTES } from "@/lib/infra/limits";
import { classifyToolStatus } from "@/lib/agent/toolUtils";
import type { TransferReceipt } from "./driveTerminal";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "driveterminal-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

async function freshModules() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  process.env.WORKSPACES_ROOT = ROOT;
  vi.resetModules();
  const store = await import("@/lib/drives/store");
  const tool = await import("./driveTerminal");
  return { store, ...tool };
}

let mods: Awaited<ReturnType<typeof freshModules>>;
beforeEach(async () => {
  mods = await freshModules();
});

function result(overrides: Partial<DriveCageResult> = {}): DriveCageResult {
  const stdout = overrides.stdout ?? Buffer.alloc(0);
  const stderr = overrides.stderr ?? Buffer.alloc(0);
  return {
    outcome: "exited",
    code: 0,
    stdout,
    stdoutBytes: stdout.length,
    stderr,
    stderrBytes: stderr.length,
    ...overrides,
  };
}

const format = (
  r: DriveCageResult,
  readOnly = true,
  mode: "explore" | "pull" | "push" = "explore",
  receipt?: TransferReceipt,
) => mods.formatDriveTerminalResult(r, { driveName: "docs", readOnly, mode, receipt });

const NOTHING = { overwritten: [], deleted: [], created: [], createdBytes: 0 };
// Some filesystems stamp change times coarsely; a real cage takes far longer to start.
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("formatDriveTerminalResult", () => {
  it("returns plain output as is", () => {
    expect(format(result({ stdout: Buffer.from("a.md\nb.md\n") }))).toBe("a.md\nb.md");
  });

  it("says a command succeeded when it printed nothing", () => {
    expect(format(result())).toBe("Command succeeded with no output.");
  });

  it("leads with an error the usage dashboard marks failed, whatever stopped the command", () => {
    for (const r of [
      result({ code: 1, stderr: Buffer.from("boom\n") }),
      result({ code: 137 }),
      result({ outcome: "timed_out", code: 124 }),
      result({ outcome: "disk_full", code: null }),
    ]) {
      expect(format(r, false)).toMatch(/^Error: /);
      expect(classifyToolStatus(format(r, false))).toBe("error");
    }
    expect(classifyToolStatus(format(result({ stdout: Buffer.from("a.md\n") })))).toBe("ok");
  });

  it("names a non-zero exit code, and nothing more", () => {
    expect(format(result({ code: 1 }))).toBe('Error: command exited with code 1 on drive "docs".');
  });

  it("names a cut and how much was shown", () => {
    const text = format(result({ stdout: Buffer.alloc(MAX_INLINE_BYTES, "a"), stdoutBytes: 2 * 1024 * 1024 }));
    expect(text).toMatch(/\n\[output truncated: first 29\.3KB of 2\.0MB shown\]$/);
  });

  it("replaces binary output whole with its size", () => {
    const pdfLike = Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.from(Array.from({ length: 30_000 }, (_, i) => (i * 7919) % 256)),
    ]);
    const text = format(result({ stdout: pdfLike, stdoutBytes: 200_000, stderr: Buffer.from("warn\n") }));
    expect(text).toBe("[binary output not shown (195.3KB)]\n[stderr]: warn");
  });

  // find -print0 and the like: a few NULs in text become line breaks, so the names stay apart.
  it("keeps mostly-text output, its null bytes shown as line breaks", () => {
    const text = format(result({ stdout: Buffer.from("docs/a.md\0docs/b.md\0") }));
    expect(text).toBe("docs/a.md\ndocs/b.md\n[2 null bytes shown as line breaks]");
  });

  it("does not take accented or non-Latin text for binary", () => {
    const text = format(result({ stdout: Buffer.from("Relevé été — 東京 ✓\n".repeat(200)) }));
    expect(text).toContain("Relevé été — 東京 ✓");
    expect(text).not.toContain("binary");
  });

  it("explains a refused write on a read-only drive", () => {
    const text = format(result({ code: 1, stderr: Buffer.from("rm: cannot remove 'a.md': Read-only file system\n") }));
    expect(text).toMatch(/^Error: command exited with code 1 on drive "docs"\.\n/);
    expect(text).toContain("[stderr]: rm: cannot remove 'a.md': Read-only file system");
    expect(text).toContain('[read-only] Drive "docs" is read-only for agents');
  });

  it("points a write on the read-only side at the mode that allows it", () => {
    const pushHit = format(
      result({
        code: 1,
        stderr: Buffer.from("cp: cannot create regular file '/workspace/a': Read-only file system\n"),
      }),
      false,
      "push",
    );
    expect(pushHit).toContain("[read-only] In push mode your workspace is read-only. To write into it, use mode pull.");
    const pullHit = format(
      result({ code: 1, stderr: Buffer.from("touch: cannot touch 'x': Read-only file system\n") }),
      true,
      "pull",
    );
    expect(pullHit).toContain('[read-only] In pull mode drive "docs" is read-only. To write to it, use mode push.');
    expect(pullHit).not.toContain("read-only for agents");
  });

  it("says links cannot be made, and how to copy instead, whichever tool was refused", () => {
    for (const stderr of [
      "ln: failed to create symbolic link 's': Operation not permitted",
      "ln: failed to create hard link 'h' => 'f': Operation not permitted",
      "cp: cannot create symbolic link 'out/awk': Operation not permitted",
      "tar: etc/awk: Cannot create symlink to '/usr/bin/mawk': Operation not permitted",
      "PermissionError: [Errno 1] Operation not permitted: 'f' -> 'x'",
    ]) {
      const text = format(result({ code: 1, stderr: Buffer.from(`${stderr}\n`) }), false, "push");
      expect(text).toContain("[links] drive_terminal cannot create links, anywhere");
    }
    const other = format(
      result({ code: 1, stderr: Buffer.from("chmod: changing permissions of 'a': Operation not permitted\n") }),
    );
    expect(other).not.toContain("[links]");
  });

  it("says a full device is the sandbox's small /tmp, not the server's disk, whichever tool hit it", () => {
    for (const stderr of [
      "sort: write failed: /tmp/sortA1b2: No space left on device",
      "OSError: [Errno 28] No space left on device",
    ]) {
      const text = format(result({ code: 1, stderr: Buffer.from(`${stderr}\n`) }));
      expect(text).toMatch(/\n\[tmp\] The sandbox's \/tmp holds 64MB; the server's disk is not full\.$/);
    }
    expect(format(result({ code: 0 }))).not.toContain("[tmp]");
  });

  it("leaves a full device to the disk-full note when the reserve stopped the cage", () => {
    const text = format(
      result({
        outcome: "disk_full",
        code: null,
        stderr: Buffer.from("cp: error writing 'x': No space left on device\n"),
      }),
      false,
    );
    expect(text).toMatch(/^Error: disk full\./);
    expect(text).not.toContain("[tmp]");
  });

  it("says /workspace is not mounted in explore mode, whichever error the read-only root gives", () => {
    const readOnlyRoot = format(
      result({
        code: 1,
        stderr: Buffer.from("cp: cannot create regular file '/workspace/a': Read-only file system\n"),
      }),
    );
    expect(readOnlyRoot).toContain("[workspace] Your workspace is not mounted in explore mode.");
    expect(readOnlyRoot).not.toContain("read-only for agents");
    const text = format(
      result({
        code: 1,
        stderr: Buffer.from("cp: cannot create regular file '/workspace/a': No such file or directory\n"),
      }),
    );
    expect(text).toContain("[workspace] Your workspace is not mounted in explore mode.");
  });

  it("keeps partial output and says why a command was stopped", () => {
    const timedOut = format(result({ outcome: "timed_out", code: 124, stdout: Buffer.from("partial") }));
    expect(timedOut).toBe("Error: command stopped after 60s, the sandbox's time limit.\npartial");
    expect(format(result({ code: 137 }))).toBe(
      "Error: command killed, most likely out of memory (the sandbox has 256MB).",
    );
  });

  // The command's own message names the path; the agent needs nothing added.
  it("leaves a path that is not there to the command's own message", () => {
    const text = format(
      result({ code: 1, stderr: Buffer.from("cp: cannot stat 'report.md': No such file or directory\n") }),
      false,
      "pull",
    );
    expect(text).toBe(
      'Error: command exited with code 1 on drive "docs".\n' +
        "[stderr]: cp: cannot stat 'report.md': No such file or directory",
    );
  });

  it("puts a pull's receipt before the command's own output", () => {
    const copied = { files: ["downloads/docs/a.md"], bytes: 3 };
    expect(
      format(result({ stdout: Buffer.from("'a.md' -> '/workspace/downloads/docs/a.md'\n") }), true, "pull", {
        mode: "pull",
        copied,
      }),
    ).toBe("Copied 1 file into your workspace (3B): downloads/docs/a.md\n'a.md' -> '/workspace/downloads/docs/a.md'");
    expect(format(result(), true, "pull", { mode: "pull", copied: { files: [], bytes: 0 } })).toBe(
      "[nothing copied] No file in your workspace changed.",
    );
  });

  it("calls a failed pull's copies partial, after the error", () => {
    const failed = format(
      result({ code: 1, stderr: Buffer.from("cp: cannot stat 'b.md': No such file or directory\n") }),
      true,
      "pull",
      { mode: "pull", copied: { files: ["a.md"], bytes: 3 } },
    );
    expect(failed.split("\n").slice(0, 3)).toEqual([
      'Error: command exited with code 1 on drive "docs".',
      "[partial] Copied 1 file into your workspace before it stopped (3B): a.md",
      "[stderr]: cp: cannot stat 'b.md': No such file or directory",
    ]);
  });

  it("ends a push with its receipt alone, and calls a failed one's partial", () => {
    const pushed = { mode: "push" as const, changes: { ...NOTHING, created: ["r.md"], createdBytes: 3 } };
    expect(format(result(), false, "push", pushed)).toBe('Pushed 1 new file to drive "docs" (3B): r.md');
    const failed = format(result({ code: 1, stderr: Buffer.from("x\n") }), false, "push", pushed);
    expect(failed).toContain('[partial] Pushed 1 new file to drive "docs" before it stopped');
    expect(format(result(), false, "push", { mode: "push", changes: NOTHING })).toBe(
      '[nothing pushed] No file on drive "docs" changed.',
    );
  });

  it("lists what a pull or push stopped by the user had already copied", () => {
    expect(
      format(result({ outcome: "aborted", code: null }), true, "pull", {
        mode: "pull",
        copied: { files: ["a.md"], bytes: 1 },
      }),
    ).toBe("[killed] Stopped by user.\n[partial] Copied 1 file into your workspace before it stopped (1B): a.md");
  });

  it("turns cage failures into errors the agent can act on", () => {
    expect(format(result({ outcome: "busy", code: null }))).toMatch(/^Error: every drive sandbox stayed busy for 30s/);
    // Whatever Docker says, a drive gone or an image missing: its text names host paths the agent must not see.
    for (const stderr of [
      "docker: Error response from daemon: cannot access path /var/lib/docker/volumes/v/_data/.drives/x: no such file or directory",
      "docker: Error response from daemon: pull access denied for paodo-workspace, repository does not exist",
      "docker: boom",
    ]) {
      expect(format(result({ outcome: "not_started", code: 125, stderr: Buffer.from(stderr) }))).toBe(
        'Error: drive "docs" is not accessible.',
      );
    }
    expect(format(result({ outcome: "aborted", code: null }))).toBe("[killed] Stopped by user.");
  });

  it("says why a writable drive's command was stopped, and that its last file may be incomplete", () => {
    expect(format(result({ outcome: "disk_full", code: null }), false)).toBe(
      "Error: disk full. Under 1.0GB free on the server: commands on writable drives are stopped, and a file being " +
        "written when it stopped may be incomplete. Ask the user to free up space.",
    );
  });

  it("shows a command's own exit 125 with its output, not as a cage failure", () => {
    expect(format(result({ code: 125, stdout: Buffer.from("hello\n") }))).toBe(
      'Error: command exited with code 125 on drive "docs".\nhello',
    );
  });
});

describe("DriveTerminalTool", () => {
  /** A real workspace folder, named ws1 as the mounts expect, for the pull's listing. */
  function workspaceDir(): string {
    const dir = path.join(ROOT, "workspaces", "ws1");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function fakeSandbox() {
    const run = vi.fn<IDriveSandbox["run"]>(async () => result({ stdout: Buffer.from("ok\n") }));
    return { sandbox: { run } as IDriveSandbox, run };
  }

  it("refuses a drive this workspace is not connected to, naming those it is, without starting a cage", async () => {
    const { sandbox, run } = fakeSandbox();
    mods.store.createDrive("docs");
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox);
    expect(await tool.invoke({ drive_name: "docs", command: "ls" })).toBe(
      'Error: no drive "docs" is connected to this workspace; it has none.',
    );
    const invoices = mods.store.createDrive("Supplier Invoices", undefined, true);
    mods.store.connectDrive(invoices.id, "ws1");
    mods.store.connectDrive(mods.store.createDrive("archive").id, "ws1");
    expect(await tool.invoke({ drive_name: "docs", command: "ls" })).toBe(
      'Error: no drive "docs" is connected to this workspace. Connected: "Supplier Invoices" (writable), "archive" (read-only).',
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("runs on the drive's id, read-only or not as the registry says at call time", async () => {
    const { sandbox, run } = fakeSandbox();
    const drive = mods.store.createDrive("Docs");
    mods.store.connectDrive(drive.id, "ws1");
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox);

    expect(await tool.invoke({ drive_name: "docs", command: "ls" })).toBe("ok");
    expect(run).toHaveBeenLastCalledWith(drive.id, "ls", expect.objectContaining({ readOnly: true }));

    mods.store.updateDrive(drive.id, { writable: true });
    await tool.invoke({ drive_name: drive.id, command: "touch x" });
    expect(run).toHaveBeenLastCalledWith(drive.id, "touch x", expect.objectContaining({ readOnly: false }));
  });

  it("mounts the workspace's root per mode: none to explore, writable to pull, read-only to push", async () => {
    const { sandbox, run } = fakeSandbox();
    const drive = mods.store.createDrive("docs", undefined, true);
    mods.store.connectDrive(drive.id, "ws1");
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox);

    await tool.invoke({ drive_name: "docs", command: "ls" });
    expect(run.mock.lastCall![2]).toMatchObject({ readOnly: false, workspace: undefined });
    await tool.invoke({ drive_name: "docs", command: "cp a /workspace/", mode: "pull" });
    expect(run.mock.lastCall![2]).toMatchObject({ readOnly: true, workspace: { id: "ws1", readOnly: false } });
    await tool.invoke({ drive_name: "docs", command: "cp /workspace/a .", mode: "push" });
    expect(run.mock.lastCall![2]).toMatchObject({ readOnly: false, workspace: { id: "ws1", readOnly: true } });
  });

  it("refuses push on a read-only drive without starting a cage, and pulls from it", async () => {
    const { sandbox, run } = fakeSandbox();
    const drive = mods.store.createDrive("docs");
    mods.store.connectDrive(drive.id, "ws1");
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox);
    expect(await tool.invoke({ drive_name: "docs", command: "cp /workspace/a .", mode: "push" })).toBe(
      'Error: drive "docs" is read-only for agents: nothing can be written to it, so push is refused. ' +
        "You can still read it in explore mode or copy from it with pull.",
    );
    expect(run).not.toHaveBeenCalled();
    expect(await tool.invoke({ drive_name: "docs", command: "cp a /workspace/", mode: "pull" })).toContain("\nok");
  });

  it("lists each of two parallel pulls' own files only, as they take turns", async () => {
    const docs = mods.store.createDrive("docs");
    const notes = mods.store.createDrive("notes");
    mods.store.connectDrive(docs.id, "ws1");
    mods.store.connectDrive(notes.id, "ws1");
    const ws = workspaceDir();
    let running = 0;
    let overlapped = false;
    const run = vi.fn<IDriveSandbox["run"]>(async (driveId) => {
      overlapped ||= running > 0;
      running += 1;
      await tick();
      fs.writeFileSync(path.join(ws, driveId === docs.id ? "invoice.txt" : "notes.md"), "x");
      await tick();
      running -= 1;
      return result();
    });
    const tool = new mods.DriveTerminalTool("ws1", ws, { run } as IDriveSandbox);
    const [fromDocs, fromNotes] = await Promise.all([
      tool.invoke({ drive_name: "docs", command: "cp invoice.txt /workspace/", mode: "pull" }),
      tool.invoke({ drive_name: "notes", command: "cp notes.md /workspace/", mode: "pull" }),
    ]);
    expect(fromDocs).toBe("Copied 1 file into your workspace (1B): invoice.txt");
    expect(fromNotes).toBe("Copied 1 file into your workspace (1B): notes.md");
    expect(overlapped).toBe(false);
  });

  it("runs explore calls at once, beside a transfer", async () => {
    const drive = mods.store.createDrive("docs");
    mods.store.connectDrive(drive.id, "ws1");
    let running = 0;
    let overlapped = false;
    const run = vi.fn<IDriveSandbox["run"]>(async () => {
      overlapped ||= running > 0;
      running += 1;
      await tick();
      running -= 1;
      return result();
    });
    const tool = new mods.DriveTerminalTool("ws1", workspaceDir(), { run } as IDriveSandbox);
    await Promise.all([
      tool.invoke({ drive_name: "docs", command: "ls" }),
      tool.invoke({ drive_name: "docs", command: "cp a /workspace/", mode: "pull" }),
    ]);
    expect(overlapped).toBe(true);
  });

  it("ends a pull with the workspace files it copied, listed by the app", async () => {
    const drive = mods.store.createDrive("docs");
    mods.store.connectDrive(drive.id, "ws1");
    const ws = workspaceDir();
    fs.writeFileSync(path.join(ws, "before.md"), "old");
    await tick();
    const run = vi.fn<IDriveSandbox["run"]>(async () => {
      await tick();
      fs.mkdirSync(path.join(ws, "downloads/docs"), { recursive: true });
      fs.writeFileSync(path.join(ws, "downloads/docs/a.md"), "abc");
      return result();
    });
    const tool = new mods.DriveTerminalTool("ws1", ws, { run } as IDriveSandbox);
    expect(await tool.invoke({ drive_name: "docs", command: "cp a.md /workspace/downloads/docs/", mode: "pull" })).toBe(
      "Copied 1 file into your workspace (3B): downloads/docs/a.md",
    );
    run.mockResolvedValueOnce(result());
    expect(await tool.invoke({ drive_name: "docs", command: "cp a.md /tmp/", mode: "pull" })).toMatch(
      /^\[nothing copied\]/,
    );
    run.mockResolvedValueOnce(
      result({ code: 1, stderr: Buffer.from("cp: cannot stat 'x': No such file or directory\n") }),
    );
    const failed = await tool.invoke({ drive_name: "docs", command: "cp x /workspace/", mode: "pull" });
    expect(failed).toMatch(/^Error: command exited with code 1 on drive "docs"\.\n\[nothing copied\] No file/);
    expect(await tool.invoke({ drive_name: "docs", command: "ls" })).not.toContain("copied");
  });

  it("mounts the drive by its own access even in push, behind the refusal", () => {
    expect(mods.mountsFor("push", false, "ws1")).toEqual({ readOnly: true, workspace: { id: "ws1", readOnly: true } });
    expect(mods.mountsFor("push", true, "ws1")).toEqual({ readOnly: false, workspace: { id: "ws1", readOnly: true } });
  });

  it("ends a push with the drive files it overwrote, and only a push that ran", async () => {
    const drive = mods.store.createDrive("docs", undefined, true);
    mods.store.connectDrive(drive.id, "ws1");
    const dir = mods.store.resolveDriveDir("ws1", "docs")!.dir;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "report.md"), "theirs");
    const run = vi.fn<IDriveSandbox["run"]>(async () => {
      fs.writeFileSync(path.join(dir, "report.md"), "mine, longer");
      return result();
    });
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", { run } as IDriveSandbox);

    expect(await tool.invoke({ drive_name: "docs", command: "cp /workspace/report.md .", mode: "push" })).toBe(
      '[overwrote] 1 existing file on drive "docs" was overwritten during this command: report.md',
    );
    expect(await tool.invoke({ drive_name: "docs", command: "sed -i s/a/b/ report.md" })).toBe(
      "Command succeeded with no output.",
    );
    run.mockResolvedValueOnce(result({ outcome: "not_started", code: 125, stderr: Buffer.from("docker: boom") }));
    expect(await tool.invoke({ drive_name: "docs", command: "cp /workspace/x .", mode: "push" })).toBe(
      'Error: drive "docs" is not accessible.',
    );
  });

  it("ends a push with the drive files it created, or says it changed none", async () => {
    const drive = mods.store.createDrive("docs", undefined, true);
    mods.store.connectDrive(drive.id, "ws1");
    const dir = mods.store.resolveDriveDir("ws1", "docs")!.dir;
    fs.mkdirSync(dir, { recursive: true });
    const run = vi.fn<IDriveSandbox["run"]>(async () => {
      fs.writeFileSync(path.join(dir, "new.md"), "mine");
      return result();
    });
    const tool = new mods.DriveTerminalTool("ws1", "/data/ws1", { run } as IDriveSandbox);

    expect(await tool.invoke({ drive_name: "docs", command: "cp /workspace/new.md .", mode: "push" })).toBe(
      'Pushed 1 new file to drive "docs" (4B): new.md',
    );
    run.mockResolvedValueOnce(result());
    expect(await tool.invoke({ drive_name: "docs", command: "ls /workspace", mode: "push" })).toBe(
      '[nothing pushed] No file on drive "docs" changed.',
    );
    run.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(dir, "half.md"), "part");
      return result({ code: 1, stderr: Buffer.from("cp: error writing 'out/b': Input/output error\n") });
    });
    const failed = await tool.invoke({ drive_name: "docs", command: "cp -r /workspace/out .", mode: "push" });
    expect(failed).toContain('[partial] Pushed 1 new file to drive "docs" before it stopped (4B): half.md');
  });

  it("refuses an empty command", async () => {
    const { sandbox, run } = fakeSandbox();
    const drive = mods.store.createDrive("docs");
    mods.store.connectDrive(drive.id, "ws1");
    expect(
      await new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox).invoke({ drive_name: "docs", command: "  " }),
    ).toBe("Error: command is empty");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("transfers taking turns", () => {
  function wsDir(id: string): string {
    const dir = path.join(ROOT, "workspaces", id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A sandbox whose runs end only when released, first started first released, recording each command. */
  function gatedSandbox() {
    const started: string[] = [];
    const releases: Array<(r: DriveCageResult) => void> = [];
    const run = vi.fn<IDriveSandbox["run"]>(async (_driveId, command, opts) => {
      if (opts.signal?.aborted) return result({ outcome: "aborted", code: null });
      started.push(String(command));
      return new Promise<DriveCageResult>((resolve) => releases.push(resolve));
    });
    const release = (r = result()) => releases.shift()!(r);
    return { sandbox: { run } as IDriveSandbox, started, release };
  }

  function writableDrive(name: string, ...workspaces: string[]) {
    const drive = mods.store.createDrive(name, undefined, true);
    for (const ws of workspaces) mods.store.connectDrive(drive.id, ws);
    fs.mkdirSync(mods.store.resolveDriveDir(workspaces[0], name)!.dir, { recursive: true });
    return drive;
  }

  it("runs one side's transfers one at a time, in the order they came", async () => {
    writableDrive("docs", "ws1");
    const { sandbox, started, release } = gatedSandbox();
    const tool = new mods.DriveTerminalTool("ws1", wsDir("ws1"), sandbox);
    const calls = ["p1", "p2", "p3"].map((command) => tool.invoke({ drive_name: "docs", command, mode: "pull" }));
    await vi.waitFor(() => expect(started).toEqual(["p1"]));
    await tick();
    expect(started).toEqual(["p1"]);
    release();
    await vi.waitFor(() => expect(started).toEqual(["p1", "p2"]));
    release();
    await vi.waitFor(() => expect(started).toEqual(["p1", "p2", "p3"]));
    release();
    expect(await Promise.all(calls)).toHaveLength(3);
  });

  it("runs transfers on different sides at once", async () => {
    writableDrive("docs", "ws1", "ws2");
    writableDrive("other", "ws1");
    const { sandbox, started, release } = gatedSandbox();
    const ws1 = new mods.DriveTerminalTool("ws1", wsDir("ws1"), sandbox);
    const ws2 = new mods.DriveTerminalTool("ws2", wsDir("ws2"), sandbox);
    const calls = [
      ws1.invoke({ drive_name: "docs", command: "pull ws1", mode: "pull" }),
      ws2.invoke({ drive_name: "docs", command: "pull ws2", mode: "pull" }),
      ws1.invoke({ drive_name: "docs", command: "push docs", mode: "push" }),
      ws1.invoke({ drive_name: "other", command: "push other", mode: "push" }),
    ];
    await vi.waitFor(() => expect(started).toHaveLength(4));
    for (let i = 0; i < 4; i++) release();
    await Promise.all(calls);
  });

  it("queues pushes onto one drive from every workspace, each reporting its own files", async () => {
    const drive = writableDrive("docs", "ws1", "ws2");
    const dir = mods.store.resolveDriveDir("ws1", "docs")!.dir;
    const { sandbox, started, release } = gatedSandbox();
    const ws1 = new mods.DriveTerminalTool("ws1", wsDir("ws1"), sandbox);
    const ws2 = new mods.DriveTerminalTool("ws2", wsDir("ws2"), sandbox);
    const first = ws1.invoke({ drive_name: drive.id, command: "cp a", mode: "push" });
    const second = ws2.invoke({ drive_name: drive.id, command: "cp b", mode: "push" });
    await vi.waitFor(() => expect(started).toEqual(["cp a"]));
    await tick();
    expect(started).toEqual(["cp a"]);
    fs.writeFileSync(path.join(dir, "a.md"), "a");
    release();
    await vi.waitFor(() => expect(started).toEqual(["cp a", "cp b"]));
    fs.writeFileSync(path.join(dir, "b.md"), "b");
    release();
    expect(await first).toBe('Pushed 1 new file to drive "docs" (1B): a.md');
    expect(await second).toBe('Pushed 1 new file to drive "docs" (1B): b.md');
  });

  it("lets the next transfer run after one whose sandbox threw", async () => {
    writableDrive("docs", "ws1");
    const run = vi
      .fn<IDriveSandbox["run"]>()
      .mockRejectedValueOnce(new Error("docker went away"))
      .mockResolvedValueOnce(result({ stdout: Buffer.from("ok\n") }));
    const tool = new mods.DriveTerminalTool("ws1", wsDir("ws1"), { run } as IDriveSandbox);
    const first = tool.invoke({ drive_name: "docs", command: "p1", mode: "pull" });
    const second = tool.invoke({ drive_name: "docs", command: "p2", mode: "pull" });
    await expect(first).rejects.toThrow("docker went away");
    expect(await second).toContain("ok");
  });

  it("answers a transfer stopped while it waits at once, starting no sandbox, and keeps the queue", async () => {
    writableDrive("docs", "ws1", "ws2");
    const { sandbox, started, release } = gatedSandbox();
    const ws1 = new mods.DriveTerminalTool("ws1", wsDir("ws1"), sandbox);
    const ws2 = new mods.DriveTerminalTool("ws2", wsDir("ws2"), sandbox);
    const running = ws1.invoke({ drive_name: "docs", command: "long push", mode: "push" });
    await vi.waitFor(() => expect(started).toEqual(["long push"]));
    const stop = new AbortController();
    const stopped = ws2.invoke({ drive_name: "docs", command: "stopped push", mode: "push" }, { signal: stop.signal });
    const after = ws2.invoke({ drive_name: "docs", command: "next push", mode: "push" });
    await tick();
    stop.abort();
    const outcome = await Promise.race([
      stopped.then(
        (text) => `resolved: ${text}`,
        (err: Error) => `rejected: ${err.message}`,
      ),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500)),
    ]);
    expect(outcome).toBe("resolved: [killed] Stopped by user.");
    expect(started).toEqual(["long push"]);
    release();
    await vi.waitFor(() => expect(started).toEqual(["long push", "next push"]));
    release();
    await Promise.all([running, after]);
    expect(started).toEqual(["long push", "next push"]);
  });

  it("keeps a later transfer waiting for one still running after a waiter left", async () => {
    writableDrive("docs", "ws1");
    const { sandbox, started, release } = gatedSandbox();
    const tool = new mods.DriveTerminalTool("ws1", wsDir("ws1"), sandbox);
    const running = tool.invoke({ drive_name: "docs", command: "p1", mode: "pull" });
    await vi.waitFor(() => expect(started).toEqual(["p1"]));
    const stop = new AbortController();
    const left = tool.invoke({ drive_name: "docs", command: "p2", mode: "pull" }, { signal: stop.signal });
    stop.abort();
    await left.catch(() => undefined);
    const later = tool.invoke({ drive_name: "docs", command: "p3", mode: "pull" });
    await tick();
    expect(started).toEqual(["p1"]);
    release();
    await vi.waitFor(() => expect(started).toEqual(["p1", "p3"]));
    release();
    await Promise.all([running, later]);
  });
});
