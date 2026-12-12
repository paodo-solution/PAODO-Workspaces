// What the agent reads back from drive_terminal, the mounts each mode asks for, and that each call takes the
// drive's access from the registry as it is now. The cage itself is faked; driveSandbox.test.ts pins its flags.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { DriveCageResult, IDriveSandbox } from "@/lib/infra/docker/driveSandbox";
import { MAX_INLINE_BYTES } from "@/lib/infra/limits";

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

const format = (r: DriveCageResult, readOnly = true, mode: "explore" | "pull" | "push" = "explore") =>
  mods.formatDriveTerminalResult(r, "docs", readOnly, mode);

describe("formatDriveTerminalResult", () => {
  it("returns plain output as is", () => {
    expect(format(result({ stdout: Buffer.from("a.md\nb.md\n") }))).toBe("a.md\nb.md");
  });

  it("says when there was no output at all", () => {
    expect(format(result())).toBe("(no output)");
  });

  it("names a cut and how to narrow the command", () => {
    const text = format(result({ stdout: Buffer.alloc(MAX_INLINE_BYTES, "a"), stdoutBytes: 2 * 1024 * 1024 }));
    expect(text).toContain("[output truncated: showing the first 29.3KB of 2.0MB.");
    expect(text).toContain("rg -l");
  });

  it("replaces binary output whole with its size", () => {
    const pdfLike = Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.from(Array.from({ length: 30_000 }, (_, i) => (i * 7919) % 256)),
    ]);
    const text = format(result({ stdout: pdfLike, stdoutBytes: 200_000, stderr: Buffer.from("warn\n") }));
    expect(text).toBe("[binary output not shown (195.3KB)]\n[stderr]: warn");
  });

  // find -print0 and the like: a few NULs in text are dropped, the text is kept.
  it("keeps mostly-text output, dropping its null bytes", () => {
    const text = format(result({ stdout: Buffer.from("docs/a.md\0docs/b.md\0") }));
    expect(text).toBe("docs/a.mddocs/b.md\n[2 null bytes removed]");
  });

  it("does not take accented or non-Latin text for binary", () => {
    const text = format(result({ stdout: Buffer.from("Relevé été — 東京 ✓\n".repeat(200)) }));
    expect(text).toContain("Relevé été — 東京 ✓");
    expect(text).not.toContain("binary");
  });

  it("explains a refused write on a read-only drive", () => {
    const text = format(result({ code: 1, stderr: Buffer.from("rm: cannot remove 'a.md': Read-only file system\n") }));
    expect(text).toContain("[stderr]: rm: cannot remove 'a.md': Read-only file system");
    expect(text).toContain('[read-only] Drive "docs" is read-only for agents');
    expect(text).toContain("[exit code 1]");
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
      expect(text).toContain("[tmp] The sandbox's /tmp holds only 64MB; the server's disk is not full.");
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
    expect(text).toContain("[disk full]");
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
    expect(timedOut).toContain("partial");
    expect(timedOut).toContain("[killed] Command stopped after 60s.");
    expect(format(result({ code: 137 }))).toContain("Most likely out of memory (the sandbox has 256m)");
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
      "[disk full] Under 1.0GB free on the server: commands on writable drives are stopped, and a file being " +
        "written when it stopped may be incomplete. Ask the user to free up space.",
    );
  });

  it("shows a command's own exit 125 with its output, not as a cage failure", () => {
    expect(format(result({ code: 125, stdout: Buffer.from("hello\n") }))).toBe("hello\n[exit code 125]");
  });
});

describe("DriveTerminalTool", () => {
  function fakeSandbox() {
    const run = vi.fn<IDriveSandbox["run"]>(async () => result({ stdout: Buffer.from("ok\n") }));
    return { sandbox: { run } as IDriveSandbox, run };
  }

  it("refuses a drive this workspace is not connected to, without starting a cage", async () => {
    const { sandbox, run } = fakeSandbox();
    mods.store.createDrive("docs");
    const text = await new mods.DriveTerminalTool("ws1", "/data/ws1", sandbox).invoke({
      drive_name: "docs",
      command: "ls",
    });
    expect(text).toBe('Error: drive "docs" is not accessible.');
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
      'Error: drive "docs" is read-only for agents, so push is refused. Use pull to copy from it.',
    );
    expect(run).not.toHaveBeenCalled();
    expect(await tool.invoke({ drive_name: "docs", command: "cp a /workspace/", mode: "pull" })).toBe("ok");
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
      '(no output)\n[overwrote] 1 existing file on drive "docs" changed during this command: report.md\n' +
        "[local copy] Delete pushed files from your workspace with execute_command (rm).",
    );
    expect(await tool.invoke({ drive_name: "docs", command: "sed -i s/a/b/ report.md" })).toBe("(no output)");
    run.mockResolvedValueOnce(result({ outcome: "not_started", code: 125, stderr: Buffer.from("docker: boom") }));
    expect(await tool.invoke({ drive_name: "docs", command: "cp /workspace/x .", mode: "push" })).toBe(
      'Error: drive "docs" is not accessible.',
    );
  });

  it("reminds to delete the local copy only after a clean push that wrote to the drive", async () => {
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
      '(no output)\n[new] 1 new file on drive "docs".\n' +
        "[local copy] Delete pushed files from your workspace with execute_command (rm).",
    );
    run.mockResolvedValueOnce(result());
    expect(await tool.invoke({ drive_name: "docs", command: "ls /workspace", mode: "push" })).toBe("(no output)");
    run.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(dir, "half.md"), "part");
      return result({ code: 1, stderr: Buffer.from("cp: error writing 'out/b': Input/output error\n") });
    });
    const failed = await tool.invoke({ drive_name: "docs", command: "cp -r /workspace/out .", mode: "push" });
    expect(failed).toContain('[new] 1 new file on drive "docs".');
    expect(failed).not.toContain("[local copy]");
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
