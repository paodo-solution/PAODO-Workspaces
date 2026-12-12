// Every app-side memory ceiling, in one place so it's visible whether every accumulating path is bounded.
// Not env knobs (doc/security_notes.md); the app container has no memory limit, so these ARE the limit.

/** Byte size for a ceiling's message ("29.4KB", "1.2MB"), so every cut or refusal says how big it was. */
export function formatOutputBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value}B` : `${(Math.round(value * 10) / 10).toFixed(1)}${units[unit]}`;
}

// ---- Subprocess capture — lib/infra/spawnCapture.ts (docker + git) ----

// Per-stream safety floor for any spawned child, far above legitimate git/docker output, so an unbounded
// `stdout +=` can never throw RangeError from a stream handler. Tools set lower bounds of their own.
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

// ---- Command output — lib/agent/tools/execOutput.ts, execCommand.ts ----

/** Output at or under this stays inline in the tool result, whole. Matches Claude Code's threshold. */
export const MAX_INLINE_BYTES = 30_000;

/** How much of an over-cap output is shown inline, as a head preview. Claude Code shows 2KB. */
export const PREVIEW_BYTES = 2_048;

// Stderr kept from each end of a spilled output, so diagnoseStderr still sees setup faults (head) and
// a build's final error (tail).
export const STDERR_SAMPLE_BYTES = 2_048;

// ---- Spill files — lib/infra/docker/containerManager.ts ----

// Ceiling on one spill file, so one command can't fill the container's writable layer (which the mid-run
// disk check, watching the workspace mount, can't see).
export const EXEC_OUTPUT_MAX_BYTES = 20 * 1024 * 1024;

// Spill files kept per container: 5 × 20MB = a deliberate 100MB budget in a layer that is never
// recreated. The agent only greps the file it was just handed.
export const EXEC_OUTPUT_KEEP = 5;

// Bytes queued for a slow sink before the file stops at a prefix, so the backlog never sits in the app's heap.
export const EXEC_OUTPUT_MAX_BACKLOG = 8 * 1024 * 1024;

// SIGTERM grace before SIGKILL, so git and npm can clean up (index.lock, staging dirs). Nothing waits on
// it: the kill is already fire-and-forget.
export const EXEC_KILL_GRACE_MS = 2_000;

// Backstop for the apt recipe replay, which every command waits on and `docker exec` can't time out.
// Minutes, so a slow mirror installing a toolchain finishes and only a real stall is cut.
export const APT_REPLAY_TIMEOUT_MS = 5 * 60_000;

// How long installing the egress relay into an older container may hold up its wake before the
// container carries on with its own proxy settings. One tiny package; only a stall reaches this.
export const PROXY_RELAY_INSTALL_TIMEOUT_MS = 2 * 60_000;

// ---- File reads — lib/agent/tools/fileRead.ts ----

// Max bytes one `file_read` pulls in, sized for LLM context; page past it with offset/limit. Enforced
// before reading (`head -c` in the container), never after.
export const MAX_FILE_READ_BYTES = 400_000;

// ---- Workspace instructions — lib/agent/promptContext.ts ----

// AGENTS.md goes into every system prompt; one this size or larger (~25k tokens) is skipped, never truncated.
export const MAX_AGENTS_MD_BYTES = 100_000;

// ---- Drive transfers — lib/agent/tools/driveDownload.ts, driveUpload.ts, lib/api/fileTreeRoutes.ts ----

// Ceiling on one file moved to or from a drive. Peak heap is ~3.7× the file (raw + base64 + stdin copy),
// so 100MB costs ~370MB. Folders move file by file, so the peak doesn't grow.
export const MAX_DRIVE_TRANSFER_BYTES = 100 * 1024 * 1024;

/** Entries a file-tree listing reads and renders per directory; bounds both the scan and the listing text. */
export const MAX_DRIVE_LISTING_ENTRIES = 1_000;

// ---- Drive terminal — lib/infra/docker/driveSandbox.ts ----

// One throwaway container per drive_terminal call. Sized for rg/jq/a stdlib script, which is the same
// work on every host; how many may run at once is the host-dependent part (capacityProfile.ts).

export const DRIVE_TERMINAL_MEMORY = "256m";
export const DRIVE_TERMINAL_CPUS = "0.5";
/** Only there to stop a fork bomb; a pipeline of a few tools needs a handful. */
export const DRIVE_TERMINAL_PIDS = 128;
/** The only writable path besides a writable drive; tmpfs pages count against DRIVE_TERMINAL_MEMORY. */
export const DRIVE_TERMINAL_TMP_SIZE = "64m";
/** Enforced inside the cage by `timeout`, so the command, not the host-side client, is what stops. */
export const DRIVE_TERMINAL_TIMEOUT_S = 60;
/** Grace `timeout` gives a command after SIGTERM before it sends SIGKILL. */
export const DRIVE_TERMINAL_TERM_GRACE_S = 5;
// Past both, the app kills the cage itself: killing the `docker run` client alone would leave the
// container running. The margin covers the cage's own start.
export const DRIVE_TERMINAL_KILL_AFTER_MS = (DRIVE_TERMINAL_TIMEOUT_S + DRIVE_TERMINAL_TERM_GRACE_S + 10) * 1000;
/** How long a call waits for a free cage before failing; what an agent turn tolerates, not a host figure. */
export const DRIVE_TERMINAL_SLOT_WAIT_MS = 30_000;
/** Largest file a command can write, cut by the kernel (RLIMIT_FSIZE); the same ceiling as drive_upload. */
export const DRIVE_TERMINAL_FILE_MAX_BYTES = MAX_DRIVE_TRANSFER_BYTES;
/** How often a cage on a writable drive checks the disk still keeps RESERVED_FREE_BYTES free. */
export const DRIVE_TERMINAL_DISK_POLL_MS = 1_000;

// ---- Live console sockets — lib/infra/realtime/wsHub.ts ----

// Backlog after which a socket gets no more output. The panel keeps 500 lines, so dropped output was
// already out of view; drops are reported (console_dropped).
export const WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

// A socket pinned at the ceiling this long is dead (no FIN), so it is terminated; a live viewer reconnects and resyncs.
export const WS_STALL_MS = 30_000;

// ---- Change events for device clients — app/api/connect/events/route.ts ----

// Open event streams at once (about one per VS Code window); past it the route answers 503 and the client retries.
export const MAX_EVENT_STREAMS = 200;
// Per device (every window of one VS Code shares its token), so one device cannot take every slot above.
export const MAX_EVENT_STREAMS_PER_DEVICE = 10;
