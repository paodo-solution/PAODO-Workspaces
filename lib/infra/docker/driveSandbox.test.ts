// The cage's security rests on its docker flags, so the argv is pinned flag by flag. The runner is driven
// with a fake `docker run` client: output bounding, the stop on abort and timeout, the slot ceiling.
import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRIVE_TERMINAL_DISK_POLL_MS,
  DRIVE_TERMINAL_KILL_AFTER_MS,
  DRIVE_TERMINAL_SLOT_WAIT_MS,
  DRIVE_TERMINAL_TIMEOUT_S,
  MAX_INLINE_BYTES,
} from "../limits";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  spawn,
}));

import { CageSlots } from "./cage";
import { DriveSandbox, classifyCageExit, driveCageArgs } from "./driveSandbox";
import type { IDockerClient } from "./dockerClient";

type FakeProc = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function fakeProc(): FakeProc {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
}

/** What Docker 28 prints, with exit 127, when the drive's folder is gone. */
const MISSING_DRIVE_STDERR =
  "docker: Error response from daemon: cannot access path /var/lib/docker/volumes/v/_data/.drives/gone: " +
  "lstat /var/lib/docker/volumes/v/_data/.drives/gone: no such file or directory\n";

function fakeDocker(cmd = vi.fn(async () => ({ stdout: "", stderr: "", code: 0 }))) {
  return { docker: { cmd, exec: vi.fn() } as unknown as IDockerClient, cmd };
}

// run() takes its slot asynchronously before spawning, so the fake client exists only a few ticks later.
async function started(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function sandbox(
  docker: IDockerClient,
  max = 4,
  hasDiskRoom = vi.fn(async () => true),
  seccompProfile = () => "/tmp/cage-seccomp.json",
) {
  return new DriveSandbox(docker, {
    image: "paodo-workspace",
    volume: () => "paodo_ws_workspaces",
    slots: new CageSlots(max),
    hasDiskRoom,
    seccompProfile,
  });
}

const SPEC = {
  name: "paodo-drive-1",
  image: "paodo-workspace",
  volume: "paodo_ws_workspaces",
  driveId: "d1",
  command: "rg -l TODO | head",
  seccompProfile: "/tmp/cage-seccomp.json",
};

describe("driveCageArgs", () => {
  it("mounts the drive read-only by the kernel when the drive is not writable", () => {
    const args = driveCageArgs({ ...SPEC, readOnly: true });
    expect(args).toContain(
      "type=volume,source=paodo_ws_workspaces,target=/drive,volume-subpath=.drives/d1,volume-nocopy,readonly",
    );
  });

  it("mounts it writable only when asked", () => {
    const args = driveCageArgs({ ...SPEC, readOnly: false });
    expect(args).toContain(
      "type=volume,source=paodo_ws_workspaces,target=/drive,volume-subpath=.drives/d1,volume-nocopy",
    );
    expect(args.join(" ")).not.toContain(",readonly");
  });

  it("isolates the cage: no network, read-only root, uid 1000, no capabilities, no new privileges", () => {
    const joined = driveCageArgs({ ...SPEC, readOnly: true }).join(" ");
    for (const flag of [
      "run --rm --name paodo-drive-1",
      "--network none",
      "--read-only",
      "--user 1000:1000",
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--security-opt seccomp=/tmp/cage-seccomp.json",
      "--log-driver none",
      "--pull never",
      "--memory=256m",
      "--memory-swap=256m",
      "--cpus=0.5",
      "--pids-limit=128",
      "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
      "-e BASH_ENV=",
      "-e HOME=/tmp",
      "-e PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "--label com.paodo.managed=drive-terminal",
      "--label com.paodo.volume=paodo_ws_workspaces",
      "-w /drive",
    ]) {
      expect(joined).toContain(flag);
    }
  });

  // One argv element, never a shell line on the host: nothing in the command reaches anything but bash -c.
  it("hands the command to bash -c as a single argument, under timeout", () => {
    const args = driveCageArgs({ ...SPEC, readOnly: true });
    expect(args.slice(-8)).toEqual(["paodo-workspace", "timeout", "-k", "5", "60", "bash", "-c", SPEC.command]);
  });

  it("runs an argv as is, without a shell", () => {
    const args = driveCageArgs({ ...SPEC, readOnly: true, command: ["python3", "-c", "print(1)", "a b"] });
    expect(args.slice(-9)).toEqual(["paodo-workspace", "timeout", "-k", "5", "60", "python3", "-c", "print(1)", "a b"]);
  });

  it("mounts nothing of the workspace unless asked", () => {
    expect(driveCageArgs({ ...SPEC, readOnly: true }).join(" ")).not.toContain("/workspace");
  });

  it("mounts the workspace's whole tree at /workspace, read-only by the kernel when asked", () => {
    const ro = driveCageArgs({ ...SPEC, readOnly: false, workspace: { id: "ws1", readOnly: true } });
    expect(ro).toContain(
      "type=volume,source=paodo_ws_workspaces,target=/workspace,volume-subpath=ws1,volume-nocopy,readonly",
    );
    expect(ro).toContain(
      "type=volume,source=paodo_ws_workspaces,target=/drive,volume-subpath=.drives/d1,volume-nocopy",
    );
    const rw = driveCageArgs({ ...SPEC, readOnly: true, workspace: { id: "ws1", readOnly: false } });
    expect(rw).toContain("type=volume,source=paodo_ws_workspaces,target=/workspace,volume-subpath=ws1,volume-nocopy");
    expect(rw).toContain(
      "type=volume,source=paodo_ws_workspaces,target=/drive,volume-subpath=.drives/d1,volume-nocopy,readonly",
    );
  });

  // Docker resolves a symlinked subpath anywhere in the volume: ws1/downloads -> ../.versioning/ws1 mounts the history.
  it.each(["ws1/downloads", "../ws2", ".versioning", "", "ws1/..", "a b"])("refuses to mount %j", (id) => {
    expect(() => driveCageArgs({ ...SPEC, readOnly: true, workspace: { id, readOnly: true } })).toThrow(
      /refusing to mount/,
    );
    expect(() => driveCageArgs({ ...SPEC, driveId: id, readOnly: true })).toThrow(/refusing to mount/);
  });
});

describe("CageSlots", () => {
  afterEach(() => vi.useRealTimers());

  it("grants up to the ceiling, then serves waiters in arrival order", async () => {
    const slots = new CageSlots(1);
    expect(await slots.acquire(1000)).toBe(true);
    const order: string[] = [];
    const a = slots.acquire(1000).then((ok) => order.push(`a:${ok}`));
    const b = slots.acquire(1000).then((ok) => order.push(`b:${ok}`));
    slots.release();
    await a;
    slots.release();
    await b;
    expect(order).toEqual(["a:true", "b:true"]);
    expect(slots.inUse).toBe(1);
  });

  it("gives up after the wait, and a release then wakes no one who left", async () => {
    vi.useFakeTimers();
    const slots = new CageSlots(1);
    await slots.acquire(1000);
    const waiting = slots.acquire(1000);
    vi.advanceTimersByTime(1000);
    expect(await waiting).toBe(false);
    slots.release();
    expect(slots.inUse).toBe(0);
  });

  it("gives up at once on an aborted call", async () => {
    const slots = new CageSlots(1);
    await slots.acquire(1000);
    const ctrl = new AbortController();
    const waiting = slots.acquire(60_000, ctrl.signal);
    ctrl.abort();
    expect(await waiting).toBe(false);
  });
});

describe("DriveSandbox.run", () => {
  let proc: FakeProc;
  beforeEach(() => {
    proc = fakeProc();
    spawn.mockReset();
    spawn.mockReturnValue(proc);
  });
  afterEach(() => vi.useRealTimers());

  it("keeps only the head of a large output and counts the rest", async () => {
    const { docker } = fakeDocker();
    const running = sandbox(docker).run("d1", "cat big", { readOnly: true });
    await started();
    proc.stdout.emit("data", Buffer.alloc(MAX_INLINE_BYTES, "a"));
    proc.stdout.emit("data", Buffer.alloc(5000, "b"));
    proc.emit("close", 0);
    const result = await running;
    expect(result.outcome).toBe("exited");
    expect(result.stdout.length).toBe(MAX_INLINE_BYTES);
    expect(result.stdoutBytes).toBe(MAX_INLINE_BYTES + 5000);
  });

  it("reports Docker refusing the cage as not started", async () => {
    const { docker } = fakeDocker();
    const running = sandbox(docker).run("gone", "ls", { readOnly: true });
    await started();
    proc.stderr.emit(
      "data",
      Buffer.from("docker: Error response from daemon: error mounting: no such file or directory"),
    );
    proc.emit("close", 125);
    const result = await running;
    expect(result.outcome).toBe("not_started");
    expect(result.stderr.toString()).toContain("no such file or directory");
  });

  it("reports a deleted drive's missing folder (exit 127) as not started", async () => {
    const { docker } = fakeDocker();
    const running = sandbox(docker).run("gone", "ls", { readOnly: true });
    await started();
    proc.stderr.emit("data", Buffer.from(MISSING_DRIVE_STDERR));
    proc.emit("close", 127);
    const result = await running;
    expect(result.outcome).toBe("not_started");
    expect(result.code).toBe(127);
  });

  it("keeps a command's own exit 125 as its result, output included", async () => {
    const { docker } = fakeDocker();
    const running = sandbox(docker).run("d1", "echo hello; exit 125", { readOnly: true });
    await started();
    proc.stdout.emit("data", Buffer.from("hello\n"));
    proc.emit("close", 125);
    const result = await running;
    expect(result.outcome).toBe("exited");
    expect(result.code).toBe(125);
    expect(result.stdout.toString()).toBe("hello\n");
  });

  // Killing the `docker run` client alone would leave the container running.
  // Docker may not have created the cage yet when the stop lands: the client dies before it can start it,
  // and rm -f takes whatever exists by then, while the slot stays held.
  it("stops an aborted call's client at once, and frees its slot only once the cage is removed", async () => {
    let removed = () => {};
    const cmd = vi.fn(
      () =>
        new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
          removed = () => resolve({ stdout: "", stderr: "Error response from daemon: No such container", code: 1 });
        }),
    );
    const { docker } = fakeDocker(cmd);
    const slots = new CageSlots(1);
    const box = new DriveSandbox(docker, {
      image: "paodo-workspace",
      volume: () => "paodo_ws_workspaces",
      slots,
      hasDiskRoom: vi.fn(async () => true),
      seccompProfile: () => "/tmp/cage-seccomp.json",
    });
    const ctrl = new AbortController();
    const running = box.run("d1", "rm -rf old", { readOnly: true, signal: ctrl.signal });
    await started();
    ctrl.abort();
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    proc.emit("close", null);
    const name = spawn.mock.calls[0][1][spawn.mock.calls[0][1].indexOf("--name") + 1];
    expect(cmd).toHaveBeenCalledWith("rm", "-f", name);
    expect(slots.inUse).toBe(1);
    removed();
    expect((await running).outcome).toBe("aborted");
    expect(slots.inUse).toBe(0);
  });

  it("stops and removes the cage when it outlives its timeout", async () => {
    vi.useFakeTimers();
    const { docker, cmd } = fakeDocker();
    const running = sandbox(docker).run("d1", "sleep 999", { readOnly: true });
    await started();
    vi.advanceTimersByTime(DRIVE_TERMINAL_KILL_AFTER_MS);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    proc.emit("close", null);
    expect(cmd).toHaveBeenCalledWith("rm", "-f", expect.stringMatching(/^paodo-drive-/));
    expect((await running).outcome).toBe("timed_out");
  });

  it("removes nothing once a cage has ended on its own", async () => {
    const { docker, cmd } = fakeDocker();
    const running = sandbox(docker).run("d1", "ls", { readOnly: true });
    await started();
    proc.emit("close", 0);
    expect((await running).outcome).toBe("exited");
    expect(proc.kill).not.toHaveBeenCalled();
    expect(cmd).not.toHaveBeenCalled();
  });

  it("refuses a writable drive's command when the disk has lost its headroom, without starting a cage", async () => {
    const { docker } = fakeDocker();
    const result = await sandbox(
      docker,
      4,
      vi.fn(async () => false),
    ).run("d1", "touch a", { readOnly: false });
    expect(result.outcome).toBe("disk_full");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not check the disk for a read-only drive", async () => {
    const { docker } = fakeDocker();
    const hasDiskRoom = vi.fn(async () => false);
    const running = sandbox(docker, 4, hasDiskRoom).run("d1", "ls", { readOnly: true });
    await started();
    proc.emit("close", 0);
    expect((await running).outcome).toBe("exited");
    expect(hasDiskRoom).not.toHaveBeenCalled();
  });

  it("stops a writable drive's cage once the disk loses its headroom mid-run", async () => {
    vi.useFakeTimers();
    const { docker, cmd } = fakeDocker();
    const hasDiskRoom = vi.fn(async () => true);
    const running = sandbox(docker, 4, hasDiskRoom).run("d1", "yes > x", { readOnly: false });
    await started();
    hasDiskRoom.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(DRIVE_TERMINAL_DISK_POLL_MS);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    proc.emit("close", null);
    expect(cmd).toHaveBeenCalledWith("rm", "-f", expect.stringMatching(/^paodo-drive-/));
    expect((await running).outcome).toBe("disk_full");
  });

  it("watches the disk when only the workspace is writable", async () => {
    const { docker } = fakeDocker();
    const result = await sandbox(
      docker,
      4,
      vi.fn(async () => false),
    ).run("d1", "cp /drive/a /workspace/", { readOnly: true, workspace: { id: "ws1", readOnly: false } });
    expect(result.outcome).toBe("disk_full");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not start a cage asked to mount a path inside a workspace", async () => {
    const { docker } = fakeDocker();
    const result = await sandbox(docker).run("d1", "ls", {
      readOnly: true,
      workspace: { id: "ws1/x", readOnly: true },
    });
    expect(result.outcome).toBe("not_started");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not start a cage without its seccomp profile", async () => {
    const { docker } = fakeDocker();
    const noProfile = () => {
      throw new Error("EACCES: cannot write the seccomp profile");
    };
    const result = await sandbox(docker, 4, undefined, noProfile).run("d1", "ls", { readOnly: true });
    expect(result.outcome).toBe("not_started");
    expect(result.stderr.toString()).toContain("seccomp profile");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("lets the command run when the disk check itself fails", async () => {
    const { docker } = fakeDocker();
    const hasDiskRoom = vi.fn(async () => {
      throw new Error("ENOENT");
    });
    const running = sandbox(docker, 4, hasDiskRoom).run("d1", "ls", { readOnly: false });
    await started();
    proc.emit("close", 0);
    expect((await running).outcome).toBe("exited");
  });

  it("answers busy when no cage frees up in time, without starting one", async () => {
    vi.useFakeTimers();
    const { docker } = fakeDocker();
    const box = sandbox(docker, 1);
    const first = box.run("d1", "sleep 30", { readOnly: true });
    await started();
    const second = box.run("d1", "ls", { readOnly: true });
    await started();
    await vi.advanceTimersByTimeAsync(DRIVE_TERMINAL_SLOT_WAIT_MS);
    expect((await second).outcome).toBe("busy");
    expect(spawn).toHaveBeenCalledTimes(1);
    proc.emit("close", 0);
    await first;
  });

  it("frees its slot when the cage ends", async () => {
    const { docker } = fakeDocker();
    const box = sandbox(docker, 1);
    const first = box.run("d1", "ls", { readOnly: true });
    await started();
    proc.emit("close", 0);
    await first;
    const next = fakeProc();
    spawn.mockReturnValue(next);
    const second = box.run("d1", "ls", { readOnly: true });
    await started();
    next.emit("close", 0);
    expect((await second).outcome).toBe("exited");
  });
});

// The command can exit 124, 125 or 137 itself, so a code alone never says the sandbox stepped in.
describe("classifyCageExit", () => {
  const ranFor = (elapsedMs: number, code: number, stderr = "") =>
    classifyCageExit({ code, stoppedBy: null, elapsedMs, stderr });
  const FULL_RUN = DRIVE_TERMINAL_TIMEOUT_S * 1000;

  it("reads 125 as Docker refusing the cage only when Docker signs the error", () => {
    expect(ranFor(300, 125, "docker: Error response from daemon: no such image")).toBe("not_started");
    expect(ranFor(300, 125, "my script failed")).toBe("exited");
  });

  // Docker 28 exits 127 for a missing volume subpath, as when a drive is deleted mid-conversation.
  it("reads 126 and 127 as Docker refusing the cage only when Docker signs the error", () => {
    expect(ranFor(300, 127, MISSING_DRIVE_STDERR)).toBe("not_started");
    expect(ranFor(300, 126, "docker: Error response from daemon: permission denied")).toBe("not_started");
    expect(ranFor(300, 127, "bash: line 1: nope: command not found")).toBe("exited");
    expect(ranFor(300, 126, "bash: line 1: ./run.sh: Permission denied")).toBe("exited");
  });

  it("reads 124 and 137 as the in-cage timeout only once it could have fired", () => {
    expect(ranFor(FULL_RUN, 124)).toBe("timed_out");
    expect(ranFor(FULL_RUN, 137)).toBe("timed_out");
    expect(ranFor(300, 124)).toBe("exited");
    expect(ranFor(300, 137)).toBe("exited");
  });

  it("puts the app's own stop and a failed spawn first", () => {
    expect(classifyCageExit({ code: 0, stoppedBy: "disk_full", elapsedMs: 300, stderr: "" })).toBe("disk_full");
    expect(classifyCageExit({ code: null, stoppedBy: null, elapsedMs: 0, stderr: "", spawnError: "ENOENT" })).toBe(
      "not_started",
    );
  });
});

describe("DriveSandbox.sweepOrphans", () => {
  it("removes this deployment's leftover cages and only those", async () => {
    const cmd = vi.fn(async (...args: string[]) =>
      args[0] === "ps" ? { stdout: "abc\ndef\n", stderr: "", code: 0 } : { stdout: "", stderr: "", code: 0 },
    );
    await sandbox(fakeDocker(cmd).docker).sweepOrphans();
    expect(cmd).toHaveBeenCalledWith(
      "ps",
      "-aq",
      "--filter",
      "label=com.paodo.managed=drive-terminal",
      "--filter",
      "label=com.paodo.volume=paodo_ws_workspaces",
    );
    expect(cmd).toHaveBeenCalledWith("rm", "-f", "abc", "def");
  });

  it("does nothing when no cage is left", async () => {
    const cmd = vi.fn(async () => ({ stdout: "", stderr: "", code: 0 }));
    await sandbox(fakeDocker(cmd).docker).sweepOrphans();
    expect(cmd).toHaveBeenCalledTimes(1);
  });
});
