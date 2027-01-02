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

// ---- Workspace instructions — lib/agent/promptContext.ts ----

// AGENTS.md goes into every system prompt; one this size or larger (~25k tokens) is skipped, never truncated.
export const MAX_AGENTS_MD_BYTES = 100_000;

// ---- Drive file tree — lib/api/fileTreeRoutes.ts ----

/** Entries a file-tree listing reads and renders per directory; bounds both the scan and the listing text. */
export const MAX_DRIVE_LISTING_ENTRIES = 1_000;

// ---- Waiting for a place — lib/infra/slots.ts ----

/** How long an agent run or a script waits when PAODO is full, before it is refused. */
export const PLACE_WAIT_MS = 2 * 60_000;
/** Agent runs waiting at once; past it one is refused at once, since each holds its conversation in memory. */
export const MAX_WAITING_AGENT_RUNS = 50;

/** Free memory kept on the server: under it no new run or script starts, and what runs carries on. */
export const RESERVED_FREE_MEMORY_BYTES = 1024 * 1024 * 1024;
export const ROOM_RECHECK_MS = 1_000;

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
/** How often a cage on a writable drive checks the disk still keeps RESERVED_FREE_BYTES free. */
export const DRIVE_TERMINAL_DISK_POLL_MS = 1_000;

// ---- MCP servers — lib/infra/docker/mcpServerSandbox.ts ----

export const MCP_SERVER_MEMORY = "256m";
export const MCP_SERVER_CPUS = "0.5";
export const MCP_SERVER_PIDS = 128;
export const MCP_SERVER_TMP_SIZE = "64m";
/** Loading run.ts, the cage's own start included. */
export const MCP_SERVER_LOAD_TIMEOUT_MS = 30_000;
/** One call. Long enough for a slow outside service, once tools can reach one. */
export const MCP_TOOL_TIMEOUT_MS = 60_000;
// Backstop inside the cage, for one the app lost track of: longer than any session, which the app ends itself.
export const MCP_SERVER_MAX_LIFETIME_S = 10 * 60;
export const MCP_SERVER_TERM_GRACE_S = 5;
/** How long a closed cage may take to leave on its own before it is killed. */
export const MCP_SERVER_CLOSE_GRACE_MS = 1_000;
/** Shorter than a script's wait: the script asking holds a place, so a long wait here would block others. */
export const MCP_SERVER_SLOT_WAIT_MS = 30_000;
/** One answer, as JSON. The app holds it whole to check it. */
export const MCP_TOOL_MAX_RESULT_BYTES = 1024 * 1024;
export const MCP_TOOL_MAX_ERROR_CHARS = 2_000;
/** Checking one value against a tool's schema, which blocks the app while it runs. It takes about 1ms. */
export const MCP_SCHEMA_CHECK_TIMEOUT_MS = 500;
/** Compiled schemas kept in memory, two per tool. Up to about 350KB each. */
export const MCP_SCHEMAS_KEPT = 100;

/** Removing a throwaway container. Docker can hang on one, which must not keep its slot or stop the app's boot. */
export const CAGE_REMOVE_TIMEOUT_MS = 15_000;

// ---- MCP terminal — lib/infra/docker/mcpTerminalSandbox.ts ----

export const MCP_TERMINAL_MEMORY = "256m";
export const MCP_TERMINAL_CPUS = "0.5";
export const MCP_TERMINAL_PIDS = 128;
export const MCP_TERMINAL_TMP_SIZE = "64m";
export const MCP_TERMINAL_CATALOG_SIZE = "16m";
/** One script. Longer than drive_terminal's: it can chain calls that each wait for a slow service. */
export const MCP_TERMINAL_TIMEOUT_S = 5 * 60;
export const MCP_TERMINAL_TERM_GRACE_S = 5;
/** Past both, plus the cage's own start, the app kills the cage itself. */
export const MCP_TERMINAL_KILL_AFTER_MS = (MCP_TERMINAL_TIMEOUT_S + MCP_TERMINAL_TERM_GRACE_S + 10) * 1000;
export const MCP_TERMINAL_DISK_POLL_MS = 1_000;
/** One `mcp` command with its arguments. */
export const MCP_TERMINAL_MAX_REQUEST_BYTES = 256 * 1024;
/** Everything one terminal may send. A hundred calls with the largest arguments fit; past it, it is a flood. */
export const MCP_TERMINAL_MAX_STREAM_BYTES = 64 * 1024 * 1024;
/** Answers written to one terminal but not yet read by it. About 30 of the largest fit; past it, it is a flood. */
export const MCP_TERMINAL_MAX_PENDING_REPLY_BYTES = 32 * 1024 * 1024;
/** The script is one argument of `bash -c`, which Linux keeps under 128KB. */
export const MCP_TERMINAL_MAX_SCRIPT_BYTES = 128 * 1024 - 1;
// Every `mcp` command of a script, help included. Stops one that loops by mistake, whatever the size of the server,
// so it is not configurable.
export const MCP_SCRIPT_MAX_CALLS = 500;

// ---- Live console sockets — lib/infra/realtime/wsHub.ts ----

// Backlog after which a socket gets no more output. The panel keeps 500 lines, so dropped output was
// already out of view; drops are reported (console_dropped).
export const WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

// A socket pinned at the ceiling this long is dead (no FIN), so it is terminated; a live viewer reconnects and resyncs.
export const WS_STALL_MS = 30_000;

// ---- Live event streams — lib/infra/realtime/eventStream.ts, each route capped on its own ----

// VS Code streams at once (about one per window), app/api/connect/events; past it 503, and the client retries.
export const MAX_DEVICE_EVENT_STREAMS = 200;
// Per device (every window of one VS Code shares its token), so one device cannot take every slot above.
export const MAX_EVENT_STREAMS_PER_DEVICE = 10;
// Graph tabs following running agents at once, app/api/workspace-graph/running; past it 503 and no dots.
export const MAX_GRAPH_RUN_STREAMS = 100;
