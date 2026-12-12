// drive_terminal's cage: one throwaway container per command, the drive mounted at /drive (read-only unless
// the drive is writable), no network, and the workspace only when a call asks. The kernel enforces read-only.
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { createLogger } from "../logger";
import type { IDockerClient } from "./dockerClient";
import { driveContentSubpath } from "../paths";
import { watchDiskRoom } from "../storage/diskSpace";
import {
  DRIVE_TERMINAL_CPUS,
  DRIVE_TERMINAL_DISK_POLL_MS,
  DRIVE_TERMINAL_KILL_AFTER_MS,
  DRIVE_TERMINAL_MEMORY,
  DRIVE_TERMINAL_PIDS,
  DRIVE_TERMINAL_SLOT_WAIT_MS,
  DRIVE_TERMINAL_TERM_GRACE_S,
  DRIVE_TERMINAL_TIMEOUT_S,
  DRIVE_TERMINAL_TMP_SIZE,
  MAX_INLINE_BYTES,
  STDERR_SAMPLE_BYTES,
} from "../limits";

const log = createLogger("driveSandbox");

export const DRIVE_MOUNT = "/drive";
export const WORKSPACE_MOUNT = "/workspace";
const MANAGED_LABEL = "com.paodo.managed=drive-terminal";
const VOLUME_LABEL = "com.paodo.volume";
const CAGE_PREFIX = "paodo-drive-";
// The image's PATH puts pyenv shims first, and its own /home/dev is visible since no home is mounted:
// the system PATH makes python3 the Debian one, standard library only, and starts it faster.
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** The workspace's own tree, mounted beside the drive for a transfer. */
export interface CageWorkspaceMount {
  id: string;
  readOnly: boolean;
}

export interface DriveCageSpec {
  name: string;
  image: string;
  volume: string;
  driveId: string;
  readOnly: boolean;
  /** A string runs under `bash -c`; an argv runs as is, so the app's own programs need no shell quoting. */
  command: string | readonly string[];
  workspace?: CageWorkspaceMount;
  /** Path, on the app's side, of the seccomp profile that keeps links off the drive (driveCageSeccomp.ts). */
  seccompProfile: string;
}

// volume-subpath follows symlinks anywhere inside the volume, so a mounted path must have no component the
// agent can create or replace: only an app-made id, one segment, never a folder inside a workspace.
const MOUNTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function mountableId(id: string): string {
  if (!MOUNTABLE_ID.test(id)) throw new Error(`refusing to mount ${JSON.stringify(id)}: not a single app-made id`);
  return id;
}

// volume-nocopy: an empty drive mounted on the cage's root-owned working directory would be chowned to root,
// locking agents out of it for good.
function volumeMount(volume: string, target: string, subpath: string, readOnly: boolean): string {
  const mount = `type=volume,source=${volume},target=${target},volume-subpath=${subpath},volume-nocopy`;
  return readOnly ? `${mount},readonly` : mount;
}

/** The whole `docker run` argv for one cage. Pure, so every flag the security story rests on is testable. */
export function driveCageArgs(spec: DriveCageSpec): string[] {
  const driveMount = volumeMount(
    spec.volume,
    DRIVE_MOUNT,
    driveContentSubpath(mountableId(spec.driveId)),
    spec.readOnly,
  );
  const workspaceMount = spec.workspace
    ? [
        "--mount",
        volumeMount(spec.volume, WORKSPACE_MOUNT, mountableId(spec.workspace.id), spec.workspace.readOnly),
        "--label",
        `com.paodo.workspace-id=${spec.workspace.id}`,
      ]
    : [];
  const command = typeof spec.command === "string" ? ["bash", "-c", spec.command] : [...spec.command];
  return [
    "run",
    "--rm",
    "--name",
    spec.name,
    "--label",
    MANAGED_LABEL,
    "--label",
    `${VOLUME_LABEL}=${spec.volume}`,
    "--label",
    `com.paodo.drive-id=${spec.driveId}`,
    "--pull",
    "never",
    // Attached output still streams; this keeps it out of the daemon's json-file log on the host disk.
    "--log-driver",
    "none",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${DRIVE_TERMINAL_TMP_SIZE}`,
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    // Explicit, since a daemon can run unconfined (Docker Desktop does): no links, no namespaces.
    "--security-opt",
    `seccomp=${spec.seccompProfile}`,
    `--memory=${DRIVE_TERMINAL_MEMORY}`,
    `--memory-swap=${DRIVE_TERMINAL_MEMORY}`,
    `--cpus=${DRIVE_TERMINAL_CPUS}`,
    `--pids-limit=${DRIVE_TERMINAL_PIDS}`,
    // An empty BASH_ENV skips the workspace profile, which would double the start time.
    "-e",
    "BASH_ENV=",
    "-e",
    "HOME=/tmp",
    "-e",
    `PATH=${SYSTEM_PATH}`,
    "--mount",
    driveMount,
    ...workspaceMount,
    "-w",
    DRIVE_MOUNT,
    spec.image,
    "timeout",
    "-k",
    String(DRIVE_TERMINAL_TERM_GRACE_S),
    String(DRIVE_TERMINAL_TIMEOUT_S),
    ...command,
  ];
}

// Cages running at once across the app. Waiters are served in arrival order; one that gives up (wait
// over, or its call aborted) leaves the queue so a release never wakes a caller that is gone.
export class CageSlots {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  acquire(waitMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", giveUp);
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const grant = () => {
        cleanup();
        this.active += 1;
        resolve(true);
      };
      const giveUp = () => {
        cleanup();
        resolve(false);
      };
      const timer = setTimeout(giveUp, waitMs);
      signal?.addEventListener("abort", giveUp, { once: true });
      this.waiters.push(grant);
    });
  }

  release(): void {
    this.active -= 1;
    this.waiters.shift()?.();
  }

  get inUse(): number {
    return this.active;
  }
}

/** Keeps the first `limit` bytes of a stream and counts the rest, so the heap never tracks the output's size. */
class StreamHead {
  private readonly chunks: Buffer[] = [];
  private kept = 0;
  total = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    const room = this.limit - this.kept;
    if (room <= 0) return;
    // Copied when cut, so the kept slice does not pin the whole chunk it came from.
    const piece = chunk.length <= room ? chunk : Buffer.from(chunk.subarray(0, room));
    this.chunks.push(piece);
    this.kept += piece.length;
  }

  get head(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

// exited: the command ran to its end, whatever its code. not_started: Docker refused the cage (exit 125 with
// its own message). busy: no cage freed up in time. disk_full: the disk lost its headroom (hasDiskRoom).
export type DriveCageOutcome = "exited" | "timed_out" | "aborted" | "busy" | "not_started" | "disk_full";

export interface DriveCageResult {
  outcome: DriveCageOutcome;
  code: number | null;
  /** The first MAX_INLINE_BYTES of stdout; stdoutBytes says how much there was in all. */
  stdout: Buffer;
  stdoutBytes: number;
  stderr: Buffer;
  stderrBytes: number;
}

export interface DriveCageRunOptions {
  /** The drive's own access. */
  readOnly: boolean;
  workspace?: CageWorkspaceMount;
  signal?: AbortSignal;
}

export interface IDriveSandbox {
  run(driveId: string, command: DriveCageSpec["command"], opts: DriveCageRunOptions): Promise<DriveCageResult>;
}

export interface DriveSandboxOptions {
  image: string;
  /** Read per call: the volume accessor throws when unconfigured, which only a test can see. */
  volume: () => string;
  slots: CageSlots;
  /** Whether the disk under a drive keeps its free headroom; a cage that can write is refused or killed without it. */
  hasDiskRoom: (driveId: string) => Promise<boolean>;
  /** The seccomp profile's path, read per cage; it throws when the profile cannot be written. */
  seccompProfile: () => string;
}

function emptyResult(outcome: DriveCageOutcome, stderr = ""): DriveCageResult {
  const err = Buffer.from(stderr);
  return { outcome, code: null, stdout: Buffer.alloc(0), stdoutBytes: 0, stderr: err, stderrBytes: err.length };
}

// `rm -f` of a cage already removed, or that --rm is removing as it exits.
const isGone = (stderr: string) => /no such container|already in progress/i.test(stderr);
// Docker exits 125, or 126/127 when the drive's folder is missing or unreadable, and signs the error
// `docker:`; a command's own 125-127 (bash: …: command not found) carries no such prefix.
const DOCKER_REFUSAL_CODES = new Set([125, 126, 127]);
const isDockerRefusal = (code: number | null, stderr: string) =>
  code !== null && DOCKER_REFUSAL_CODES.has(code) && /^docker:/.test(stderr);

export type StopReason = "timed_out" | "aborted" | "disk_full";

export interface CageExit {
  code: number | null;
  stoppedBy: StopReason | null;
  elapsedMs: number;
  stderr: string;
  spawnError?: string;
}

// The command can exit 124-127 or 137 itself: 124/137 mean `timeout` only once it could have fired,
// and 125-127 mean Docker refused the cage only when Docker says so.
export function classifyCageExit({ code, stoppedBy, elapsedMs, stderr, spawnError }: CageExit): DriveCageOutcome {
  if (stoppedBy) return stoppedBy;
  if (spawnError || isDockerRefusal(code, stderr)) return "not_started";
  const couldTimeOut = elapsedMs >= DRIVE_TERMINAL_TIMEOUT_S * 1000;
  if ((code === 124 || code === 137) && couldTimeOut) return "timed_out";
  return "exited";
}

export class DriveSandbox implements IDriveSandbox {
  constructor(
    private readonly docker: IDockerClient,
    private readonly opts: DriveSandboxOptions,
  ) {}

  async run(driveId: string, command: DriveCageSpec["command"], opts: DriveCageRunOptions): Promise<DriveCageResult> {
    const { signal } = opts;
    // The workspace sits on the drives' volume, so the drive's disk check covers its writes too.
    const writes = !opts.readOnly || opts.workspace?.readOnly === false;
    if (writes && !(await this.diskRoom(driveId))) {
      log.warn({ event: "drive_terminal_disk_full", outcome: "command_not_started", driveId }, "low disk space");
      return emptyResult("disk_full");
    }
    if (!(await this.opts.slots.acquire(DRIVE_TERMINAL_SLOT_WAIT_MS, signal))) {
      if (signal?.aborted) return emptyResult("aborted");
      log.warn(
        { event: "drive_terminal_busy", outcome: "command_not_started", driveId, inUse: this.opts.slots.inUse },
        "no drive_terminal cage freed up in time",
      );
      return emptyResult("busy");
    }
    try {
      return await this.runCage(driveId, command, opts, writes);
    } finally {
      this.opts.slots.release();
    }
  }

  // A failed check lets the command run: a missing drive is Docker's to report, and a flaky statfs must
  // not block every writable drive.
  private async diskRoom(driveId: string): Promise<boolean> {
    try {
      return await this.opts.hasDiskRoom(driveId);
    } catch (err) {
      log.warn({ event: "drive_terminal_disk_check_failed", driveId, err }, "disk-space check failed");
      return true;
    }
  }

  private runCage(
    driveId: string,
    command: DriveCageSpec["command"],
    { readOnly, workspace, signal }: DriveCageRunOptions,
    writes: boolean,
  ): Promise<DriveCageResult> {
    const name = `${CAGE_PREFIX}${randomUUID()}`;
    let args: string[];
    try {
      args = driveCageArgs({
        name,
        image: this.opts.image,
        volume: this.opts.volume(),
        driveId,
        readOnly,
        command,
        workspace,
        seccompProfile: this.opts.seccompProfile(),
      });
    } catch (err) {
      return Promise.resolve(emptyResult("not_started", err instanceof Error ? err.message : String(err)));
    }
    const startedAt = Date.now();

    return new Promise((resolve) => {
      let proc: ReturnType<typeof spawn>;
      try {
        proc = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        resolve(emptyResult("not_started", err instanceof Error ? err.message : String(err)));
        return;
      }
      const stdout = new StreamHead(MAX_INLINE_BYTES);
      const stderr = new StreamHead(STDERR_SAMPLE_BYTES);
      proc.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      proc.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      proc.stdout?.on("error", () => {});
      proc.stderr?.on("error", () => {});

      // Each stop trigger leaves its cleanup here; finish runs them all once the client has exited.
      const cleanups: Array<() => void> = [];
      let stoppedBy: StopReason | null = null;
      // The client, which alone creates then starts the cage, dies at once: a cage not started yet never
      // will be, and finish removes whatever Docker did make, running or not.
      const stop = (reason: StopReason) => {
        if (stoppedBy) return;
        stoppedBy = reason;
        proc.kill("SIGKILL");
      };

      const deadline = setTimeout(() => stop("timed_out"), DRIVE_TERMINAL_KILL_AFTER_MS);
      deadline.unref?.();
      cleanups.push(() => clearTimeout(deadline));
      const onAbort = () => stop("aborted");
      if (signal?.aborted) onAbort();
      else {
        signal?.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => signal?.removeEventListener("abort", onAbort));
      }
      // Mid-run counterpart of the check in run(): a writable mount can fill the disk while the command runs.
      if (writes) {
        cleanups.push(
          watchDiskRoom(
            () => this.diskRoom(driveId),
            DRIVE_TERMINAL_DISK_POLL_MS,
            () => stop("disk_full"),
          ),
        );
      }

      let settled = false;
      const finish = (code: number | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        for (const cleanup of cleanups) cleanup();
        const outcome = classifyCageExit({
          code,
          stoppedBy,
          elapsedMs: Date.now() - startedAt,
          stderr: stderr.head.toString(),
          spawnError,
        });
        if (outcome === "not_started") {
          log.warn(
            {
              event: "drive_terminal_not_started",
              outcome: "command_not_started",
              driveId,
              stderr: stderr.head.toString(),
            },
            "docker refused the drive_terminal cage",
          );
        }
        const result: DriveCageResult = {
          outcome,
          code,
          stdout: stdout.head,
          stdoutBytes: stdout.total,
          stderr: spawnError ? Buffer.from(spawnError) : stderr.head,
          stderrBytes: spawnError ? Buffer.byteLength(spawnError) : stderr.total,
        };
        // A stopped call keeps its slot until its cage is gone, so it can never run beyond the ceiling.
        if (stoppedBy) void this.removeCage(name, driveId).then(() => resolve(result));
        else resolve(result);
      };
      proc.on("close", (code) => finish(code));
      proc.on("error", (err) => finish(null, err.message));
    });
  }

  /** `rm -f` kills a running cage and removes a created one; it never rejects. */
  private async removeCage(name: string, driveId: string): Promise<void> {
    const r = await this.docker.cmd("rm", "-f", name).catch((err: Error) => ({ code: 1, stderr: err.message }));
    if (r.code !== 0 && !isGone(r.stderr)) {
      log.warn({ event: "drive_terminal_remove_failed", driveId, cage: name, stderr: r.stderr }, "cage removal failed");
    }
  }

  // Boot-time: a cage outlives the app only if the app died mid-call. Scoped to this deployment's
  // volume, so another deployment on the same daemon keeps its own.
  async sweepOrphans(): Promise<void> {
    const ls = await this.docker.cmd(
      "ps",
      "-aq",
      "--filter",
      `label=${MANAGED_LABEL}`,
      "--filter",
      `label=${VOLUME_LABEL}=${this.opts.volume()}`,
    );
    if (ls.code !== 0) {
      log.warn({ event: "drive_terminal_sweep_failed", stderr: ls.stderr }, "could not list orphaned drive cages");
      return;
    }
    const ids = ls.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!ids.length) return;
    const rm = await this.docker.cmd("rm", "-f", ...ids);
    if (rm.code !== 0) {
      log.warn({ event: "drive_terminal_sweep_failed", stderr: rm.stderr }, "could not remove orphaned drive cages");
      return;
    }
    log.info({ event: "drive_terminal_orphans_removed", count: ids.length }, "removed orphaned drive cages");
  }
}
