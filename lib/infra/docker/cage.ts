// What every throwaway container for untrusted code shares: its isolation flags, the ceiling on how many run at
// once, and its removal. drive_terminal's cage is driveSandbox.ts, an MCP server's is mcpServerSandbox.ts.
import type { ChildProcess } from "child_process";
import { CAGE_REMOVE_TIMEOUT_MS } from "../limits";
import { watchDiskRoom } from "../storage/diskSpace";
import { envArgs, type DockerResult, type IDockerClient } from "./dockerClient";

const VOLUME_LABEL = "com.paodo.volume";
const managedLabel = (kind: string) => `com.paodo.managed=${kind}`;
// The image's PATH puts pyenv shims first, and its own /home/dev is visible since no home is mounted:
// the system PATH makes python3 the Debian one, standard library only, and starts it faster.
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

// volume-subpath follows symlinks anywhere inside the volume, so a mounted path must have no component the
// agent can create or replace: only an app-made id, one segment, never a folder inside a workspace.
const MOUNTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function mountableId(id: string): string {
  if (!MOUNTABLE_ID.test(id)) throw new Error(`refusing to mount ${JSON.stringify(id)}: not a single app-made id`);
  return id;
}

// volume-nocopy: an empty drive mounted on the cage's root-owned working directory would be chowned to root,
// locking agents out of it for good.
export function volumeMount(volume: string, target: string, subpath: string, readOnly: boolean): string {
  const mount = `type=volume,source=${volume},target=${target},volume-subpath=${subpath},volume-nocopy`;
  return readOnly ? `${mount},readonly` : mount;
}

export interface CageSpec {
  /** Names the sort of cage in its label, so each sandbox sweeps only its own. */
  kind: string;
  name: string;
  image: string;
  volume: string;
  labels: string[];
  /** Built by volumeMount. */
  mounts: string[];
  workdir: string;
  /** Path, on the app's side, of the seccomp profile that refuses links (driveCageSeccomp.ts). */
  seccompProfile: string;
  memory: string;
  cpus: string;
  pids: number;
  tmpSize: string;
  /** More in-memory folders, as `--tmpfs` values. */
  tmpfs?: string[];
  /** Keeps stdin open, for a cage the app talks to. */
  interactive?: boolean;
  /** The Docker network to join; none when left out. */
  network?: string;
  env?: Record<string, string>;
  /** `timeout`, inside the cage, is what stops the command. */
  timeoutS: number;
  termGraceS: number;
  command: readonly string[];
}

/** The whole `docker run` argv for one cage. Pure, so every flag the security story rests on is testable. */
export function cageArgs(spec: CageSpec): string[] {
  const labels = [managedLabel(spec.kind), `${VOLUME_LABEL}=${spec.volume}`, ...spec.labels];
  return [
    "run",
    "--rm",
    ...(spec.interactive ? ["-i"] : []),
    "--name",
    spec.name,
    ...labels.flatMap((label) => ["--label", label]),
    "--pull",
    "never",
    // Attached output still streams; this keeps it out of the daemon's json-file log on the host disk.
    "--log-driver",
    "none",
    "--network",
    spec.network ?? "none",
    "--read-only",
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,size=${spec.tmpSize}`,
    ...(spec.tmpfs ?? []).flatMap((mount) => ["--tmpfs", mount]),
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    // Explicit, since a daemon can run unconfined (Docker Desktop does): no links, no namespaces.
    "--security-opt",
    `seccomp=${spec.seccompProfile}`,
    `--memory=${spec.memory}`,
    `--memory-swap=${spec.memory}`,
    `--cpus=${spec.cpus}`,
    `--pids-limit=${spec.pids}`,
    // An empty BASH_ENV skips the workspace profile, which would double the start time.
    "-e",
    "BASH_ENV=",
    "-e",
    "HOME=/tmp",
    "-e",
    `PATH=${SYSTEM_PATH}`,
    ...envArgs(spec.env),
    ...spec.mounts.flatMap((mount) => ["--mount", mount]),
    "-w",
    spec.workdir,
    spec.image,
    "timeout",
    "-k",
    String(spec.termGraceS),
    String(spec.timeoutS),
    ...spec.command,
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
export class StreamHead {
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

// `rm -f` of a cage already removed, or that --rm is removing as it exits.
const isGone = (stderr: string) => /no such container|already in progress/i.test(stderr);
// Docker exits 125, or 126/127 when the drive's folder is missing or unreadable, and signs the error
// `docker:`; a command's own 125-127 (bash: …: command not found) carries no such prefix.
const DOCKER_REFUSAL_CODES = new Set([125, 126, 127]);
export const isDockerRefusal = (code: number | null, stderr: string) =>
  code !== null && DOCKER_REFUSAL_CODES.has(code) && /^docker:/.test(stderr);

export type StopReason = "timed_out" | "aborted" | "disk_full";

/** How one cage's command ended. */
export interface CageEnd {
  code: number | null;
  /** Set when the app stopped it. */
  stoppedBy: StopReason | null;
  elapsedMs: number;
  spawnError?: string;
}

export interface CageWatch {
  killAfterMs: number;
  signal?: AbortSignal;
  /** For a cage that can write: stops it once the disk loses its headroom. */
  disk?: { hasRoom: () => Promise<boolean>; pollMs: number };
  /** Removes the cage, once a stop has killed its client. */
  remove: () => Promise<void>;
}

// Follows a `docker run` client to its end. Stopping kills the client, which alone creates then starts the cage:
// one not started yet never will be, and `remove` takes whatever Docker did make, running or not.
export function superviseCage(proc: ChildProcess, watch: CageWatch): Promise<CageEnd> {
  const { signal, disk } = watch;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    // Each stop trigger leaves its cleanup here; finish runs them all once the client has exited.
    const cleanups: Array<() => void> = [];
    let stoppedBy: StopReason | null = null;
    const stop = (reason: StopReason) => {
      if (stoppedBy) return;
      stoppedBy = reason;
      proc.kill("SIGKILL");
    };

    const deadline = setTimeout(() => stop("timed_out"), watch.killAfterMs);
    deadline.unref?.();
    cleanups.push(() => clearTimeout(deadline));
    const onAbort = () => stop("aborted");
    if (signal?.aborted) onAbort();
    else {
      signal?.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal?.removeEventListener("abort", onAbort));
    }
    if (disk) cleanups.push(watchDiskRoom(disk.hasRoom, disk.pollMs, () => stop("disk_full")));

    let settled = false;
    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      for (const cleanup of cleanups) cleanup();
      const end: CageEnd = { code, stoppedBy, elapsedMs: Date.now() - startedAt, spawnError };
      // A stopped call keeps its slot until its cage is gone, so it can never run beyond the ceiling.
      if (stoppedBy) void watch.remove().then(() => resolve(end));
      else resolve(end);
    };
    proc.on("close", (code) => finish(code));
    proc.on("error", (err) => finish(null, err.message));
  });
}

/** `docker rm -f`, given up on after a while. It never rejects. */
function forceRemove(docker: IDockerClient, ids: string[]): Promise<Pick<DockerResult, "code" | "stderr">> {
  return new Promise((resolve) => {
    const giveUp = () => resolve({ code: 1, stderr: `docker rm did not answer in ${CAGE_REMOVE_TIMEOUT_MS / 1000}s` });
    const timer = setTimeout(giveUp, CAGE_REMOVE_TIMEOUT_MS);
    docker
      .cmd("rm", "-f", ...ids)
      .then(resolve, (err: Error) => resolve({ code: 1, stderr: err.message }))
      .finally(() => clearTimeout(timer));
  });
}

/** `rm -f` kills a running cage and removes a created one. Answers why it failed, or null; it never rejects. */
export async function removeCage(docker: IDockerClient, name: string): Promise<string | null> {
  const r = await forceRemove(docker, [name]);
  return r.code === 0 || isGone(r.stderr) ? null : r.stderr;
}

// Boot-time: a cage outlives the app only if the app died mid-call. Scoped to this deployment's
// volume, so another deployment on the same daemon keeps its own.
export async function sweepCages(
  docker: IDockerClient,
  kind: string,
  volume: string,
): Promise<{ removed: number } | { failed: "list" | "remove"; stderr: string }> {
  const filters = [managedLabel(kind), `${VOLUME_LABEL}=${volume}`].flatMap((label) => ["--filter", `label=${label}`]);
  const ls = await docker.cmd("ps", "-aq", ...filters);
  if (ls.code !== 0) return { failed: "list", stderr: ls.stderr };
  const ids = ls.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!ids.length) return { removed: 0 };
  const rm = await forceRemove(docker, ids);
  return rm.code === 0 ? { removed: ids.length } : { failed: "remove", stderr: rm.stderr };
}
