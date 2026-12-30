// drive_terminal's cage: one throwaway container per command, the drive mounted at /drive (read-only unless
// the drive is writable), no network, and the workspace only when a call asks. The kernel enforces read-only.
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { createLogger } from "../logger";
import type { IDockerClient } from "./dockerClient";
import {
  cageArgs,
  isDockerRefusal,
  mountableId,
  removeCage,
  StreamHead,
  superviseCage,
  sweepCages,
  volumeMount,
  type CageEnd,
  type CageSlots,
} from "./cage";
import { driveContentSubpath } from "../paths";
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
const CAGE_KIND = "drive-terminal";
const CAGE_PREFIX = "paodo-drive-";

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

/** The whole `docker run` argv for one drive cage. */
export function driveCageArgs(spec: DriveCageSpec): string[] {
  const { workspace, volume } = spec;
  const mounts = [volumeMount(volume, DRIVE_MOUNT, driveContentSubpath(mountableId(spec.driveId)), spec.readOnly)];
  const labels = [`com.paodo.drive-id=${spec.driveId}`];
  if (workspace) {
    mounts.push(volumeMount(volume, WORKSPACE_MOUNT, mountableId(workspace.id), workspace.readOnly));
    labels.push(`com.paodo.workspace-id=${workspace.id}`);
  }
  return cageArgs({
    kind: CAGE_KIND,
    name: spec.name,
    image: spec.image,
    volume,
    labels,
    mounts,
    workdir: DRIVE_MOUNT,
    seccompProfile: spec.seccompProfile,
    memory: DRIVE_TERMINAL_MEMORY,
    cpus: DRIVE_TERMINAL_CPUS,
    pids: DRIVE_TERMINAL_PIDS,
    tmpSize: DRIVE_TERMINAL_TMP_SIZE,
    timeoutS: DRIVE_TERMINAL_TIMEOUT_S,
    termGraceS: DRIVE_TERMINAL_TERM_GRACE_S,
    command: typeof spec.command === "string" ? ["bash", "-c", spec.command] : spec.command,
  });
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

// The command can exit 124-127 or 137 itself: 124/137 mean `timeout` only once it could have fired,
// and 125-127 mean Docker refused the cage only when Docker says so.
export function classifyCageExit({
  code,
  stoppedBy,
  elapsedMs,
  stderr,
  spawnError,
}: CageEnd & { stderr: string }): DriveCageOutcome {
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

  private async runCage(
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
      return emptyResult("not_started", err instanceof Error ? err.message : String(err));
    }
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return emptyResult("not_started", err instanceof Error ? err.message : String(err));
    }
    const stdout = new StreamHead(MAX_INLINE_BYTES);
    const stderr = new StreamHead(STDERR_SAMPLE_BYTES);
    proc.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    proc.stdout?.on("error", () => {});
    proc.stderr?.on("error", () => {});

    const end = await superviseCage(proc, {
      killAfterMs: DRIVE_TERMINAL_KILL_AFTER_MS,
      signal,
      ...(writes ? { disk: { hasRoom: () => this.diskRoom(driveId), pollMs: DRIVE_TERMINAL_DISK_POLL_MS } } : {}),
      remove: () => this.removeCage(name, driveId),
    });
    const { code, spawnError } = end;
    const outcome = classifyCageExit({ ...end, stderr: stderr.head.toString() });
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
    return {
      outcome,
      code,
      stdout: stdout.head,
      stdoutBytes: stdout.total,
      stderr: spawnError ? Buffer.from(spawnError) : stderr.head,
      stderrBytes: spawnError ? Buffer.byteLength(spawnError) : stderr.total,
    };
  }

  private async removeCage(name: string, driveId: string): Promise<void> {
    const stderr = await removeCage(this.docker, name);
    if (stderr !== null) {
      log.warn({ event: "drive_terminal_remove_failed", driveId, cage: name, stderr }, "cage removal failed");
    }
  }

  /** Boot-time: removes the cages a crashed app left behind. */
  async sweepOrphans(): Promise<void> {
    const swept = await sweepCages(this.docker, CAGE_KIND, this.opts.volume());
    if ("failed" in swept) {
      log.warn(
        { event: "drive_terminal_sweep_failed", step: swept.failed, stderr: swept.stderr },
        "could not remove orphaned drive cages",
      );
    } else if (swept.removed) {
      log.info({ event: "drive_terminal_orphans_removed", count: swept.removed }, "removed orphaned drive cages");
    }
  }
}
