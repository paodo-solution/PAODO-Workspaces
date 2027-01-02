// mcp_terminal's cage: one throwaway container per script, with the workspace's files at /workspace and a catalogue
// of its MCP servers' tools. No network and no server code: an `mcp` command is a message the app answers.
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { createLogger } from "../logger";
import {
  MAX_INLINE_BYTES,
  MCP_TERMINAL_CATALOG_SIZE,
  MCP_TERMINAL_CPUS,
  MCP_TERMINAL_DISK_POLL_MS,
  MCP_TERMINAL_KILL_AFTER_MS,
  MCP_TERMINAL_MAX_PENDING_REPLY_BYTES,
  MCP_TERMINAL_MAX_REQUEST_BYTES,
  MCP_TERMINAL_MAX_SCRIPT_BYTES,
  MCP_TERMINAL_MAX_STREAM_BYTES,
  MCP_TERMINAL_MEMORY,
  MCP_TERMINAL_PIDS,
  PLACE_WAIT_MS,
  MCP_TERMINAL_TERM_GRACE_S,
  MCP_TERMINAL_TIMEOUT_S,
  MCP_TERMINAL_TMP_SIZE,
  STDERR_SAMPLE_BYTES,
} from "../limits";
import {
  cageArgs,
  isDockerRefusal,
  mountableId,
  removeCage,
  StreamHead,
  superviseCage,
  sweepCages,
  volumeMount,
} from "./cage";
import type { Slots } from "../slots";
import { asTextArray, LineReader, messageLine, parseCageMessage } from "./cageMessages";
import type { IDockerClient } from "./dockerClient";
import {
  CATALOG_MOUNT,
  COMMAND_MOUNT,
  TERMINAL_PROGRAM,
  type Catalog,
  type TerminalReply,
  type TerminalStart,
} from "./mcpTerminalProgram";

const log = createLogger("mcpTerminalSandbox");

const CAGE_KIND = "mcp-terminal";
// The largest honest line: a request whose every byte JSON had to escape.
const MAX_LINE_BYTES = MCP_TERMINAL_MAX_REQUEST_BYTES * 6 + 4_096;

/** "failed": the terminal itself ended before the script did, so what the script had time to do is unknown. */
export type TerminalOutcome =
  "exited" | "failed" | "timed_out" | "aborted" | "busy" | "not_started" | "disk_full" | "script_too_long";

export interface TerminalResult {
  outcome: TerminalOutcome;
  code: number | null;
  /** The first bytes of each stream; the counts say how much there was in all. */
  stdout: Buffer;
  stdoutBytes: number;
  stderr: Buffer;
  stderrBytes: number;
}

export interface TerminalRun {
  workspaceId: string;
  script: string;
  catalog: Catalog;
  /** Answers one `mcp` command, from arguments the script chose freely. Never rejects. */
  onCommand(argv: string[]): Promise<{ ok: boolean; text: string }>;
  signal?: AbortSignal;
}

export interface IMcpTerminalSandbox {
  run(run: TerminalRun): Promise<TerminalResult>;
}

export interface McpTerminalSandboxOptions {
  image: string;
  /** Read per cage: the volume accessor throws when unconfigured. */
  volume: () => string;
  slots: Slots;
  seccompProfile: () => string;
  /** Whether the disk under a workspace keeps its free headroom. */
  hasDiskRoom: (workspaceId: string) => Promise<boolean>;
}

/** The whole `docker run` argv for one terminal. */
export function mcpTerminalCageArgs(spec: {
  name: string;
  image: string;
  volume: string;
  workspaceId: string;
  seccompProfile: string;
}): string[] {
  const { workspaceId, ...cage } = spec;
  return cageArgs({
    ...cage,
    kind: CAGE_KIND,
    labels: [`com.paodo.workspace-id=${workspaceId}`],
    mounts: [volumeMount(spec.volume, "/workspace", mountableId(workspaceId), false)],
    tmpfs: [
      `${CATALOG_MOUNT}:rw,nosuid,nodev,noexec,uid=1000,mode=755,size=${MCP_TERMINAL_CATALOG_SIZE}`,
      `${COMMAND_MOUNT}:rw,exec,nosuid,nodev,uid=1000,mode=755,size=64k`,
    ],
    workdir: CATALOG_MOUNT,
    memory: MCP_TERMINAL_MEMORY,
    cpus: MCP_TERMINAL_CPUS,
    pids: MCP_TERMINAL_PIDS,
    tmpSize: MCP_TERMINAL_TMP_SIZE,
    interactive: true,
    timeoutS: MCP_TERMINAL_TIMEOUT_S,
    termGraceS: MCP_TERMINAL_TERM_GRACE_S,
    command: ["node", "--input-type=module", "-e", TERMINAL_PROGRAM],
  });
}

const nothingRan = (outcome: TerminalOutcome): TerminalResult => ({
  outcome,
  code: null,
  stdout: Buffer.alloc(0),
  stdoutBytes: 0,
  stderr: Buffer.alloc(0),
  stderrBytes: 0,
});

const byteCount = (value: unknown, atLeast: number): number =>
  typeof value === "number" && Number.isSafeInteger(value) ? Math.max(value, atLeast) : atLeast;

export class McpTerminalSandbox implements IMcpTerminalSandbox {
  constructor(
    private readonly docker: IDockerClient,
    private readonly opts: McpTerminalSandboxOptions,
  ) {}

  async run(run: TerminalRun): Promise<TerminalResult> {
    const { workspaceId, signal } = run;
    const { slots } = this.opts;
    if (Buffer.byteLength(run.script) > MCP_TERMINAL_MAX_SCRIPT_BYTES) return nothingRan("script_too_long");
    if (!(await this.diskRoom(workspaceId))) {
      log.warn({ event: "mcp_terminal_disk_full", outcome: "script_not_started", workspaceId }, "low disk space");
      return nothingRan("disk_full");
    }
    if (!(await slots.acquire(PLACE_WAIT_MS, signal))) {
      if (signal?.aborted) return nothingRan("aborted");
      log.warn(
        { event: "mcp_terminal_busy", outcome: "script_not_started", workspaceId, inUse: slots.inUse },
        "no MCP terminal freed up in time",
      );
      return nothingRan("busy");
    }
    try {
      return await this.runCage(run);
    } catch (err) {
      log.warn({ event: "mcp_terminal_not_started", outcome: "script_not_started", workspaceId, err }, "cage failed");
      return nothingRan("not_started");
    } finally {
      slots.release();
    }
  }

  // A failed check lets the script run: a flaky statfs must not block every agent.
  private async diskRoom(workspaceId: string): Promise<boolean> {
    try {
      return await this.opts.hasDiskRoom(workspaceId);
    } catch (err) {
      log.warn({ event: "mcp_terminal_disk_check_failed", workspaceId, err }, "disk-space check failed");
      return true;
    }
  }

  private async runCage({ workspaceId, script, catalog, onCommand, signal }: TerminalRun): Promise<TerminalResult> {
    const name = `paodo-mcp-terminal-${randomUUID()}`;
    const args = mcpTerminalCageArgs({
      name,
      image: this.opts.image,
      volume: this.opts.volume(),
      workspaceId,
      seccompProfile: this.opts.seccompProfile(),
    });
    const proc = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const output = { stdout: new StreamHead(MAX_INLINE_BYTES), stderr: new StreamHead(STDERR_SAMPLE_BYTES) };
    // Docker's own words, or the terminal program's if it crashed: the script's stderr comes as messages.
    const clientStderr = new StreamHead(STDERR_SAMPLE_BYTES);
    const totals = { stdout: 0, stderr: 0 };
    let received = 0;
    let unanswered = 0;
    let pendingReplyBytes = 0;
    let exited = false;
    let flooded = false;
    const stopFlood = () => {
      if (flooded) return;
      flooded = true;
      proc.kill("SIGKILL");
      const details = { workspaceId, received, unanswered, pendingReplyBytes };
      log.warn({ event: "mcp_terminal_flood", outcome: "cage_stopped", ...details }, "message flood");
    };

    // A terminal that stops reading leaves its answers in the app's memory, so they are bounded in bytes too.
    const answer = (reply: TerminalReply) => {
      if (flooded) return;
      const line = Buffer.from(messageLine(reply));
      pendingReplyBytes += line.length;
      if (pendingReplyBytes > MCP_TERMINAL_MAX_PENDING_REPLY_BYTES) return stopFlood();
      proc.stdin.write(line, () => {
        pendingReplyBytes -= line.length;
        unanswered--;
      });
    };
    const receive = (line: string) => {
      if (flooded) return;
      const message = parseCageMessage(line);
      if (message?.type === "output" && typeof message.data === "string") {
        output[message.stream === "stderr" ? "stderr" : "stdout"].push(Buffer.from(message.data, "base64"));
      } else if (message?.type === "exit") {
        exited = true;
        totals.stdout = byteCount(message.stdoutBytes, 0);
        totals.stderr = byteCount(message.stderrBytes, 0);
      } else if (message?.type === "command" && typeof message.id === "number" && Array.isArray(message.argv)) {
        // Each honest command is a process waiting for its answer, so there are never more than the cage may run.
        if (++unanswered > MCP_TERMINAL_PIDS) return stopFlood();
        const { id } = message;
        void onCommand(asTextArray(message.argv)).then((reply) => answer({ id, ...reply }));
      }
    };
    const onLineError = (err: unknown) =>
      log.warn({ event: "mcp_terminal_message_dropped", outcome: "message_ignored", workspaceId, err }, "bad message");
    const lines = new LineReader(MAX_LINE_BYTES, receive, stopFlood, onLineError);
    proc.stdout.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > MCP_TERMINAL_MAX_STREAM_BYTES) stopFlood();
      if (!flooded) lines.push(chunk);
    });
    proc.stderr.on("data", (chunk: Buffer) => clientStderr.push(chunk));
    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream.on("error", () => {});
    proc.stdin.write(messageLine({ script, catalog } satisfies TerminalStart));

    const remove = () => this.removeCage(name, workspaceId);
    const end = await superviseCage(proc, {
      killAfterMs: MCP_TERMINAL_KILL_AFTER_MS,
      signal,
      disk: { hasRoom: () => this.diskRoom(workspaceId), pollMs: MCP_TERMINAL_DISK_POLL_MS },
      remove,
    });
    const refusal = clientStderr.head.toString();
    if (end.spawnError || isDockerRefusal(end.code, refusal)) {
      throw new Error(end.spawnError ?? refusal);
    }
    // Killed for flooding the stream: nothing else has removed the cage yet.
    if (end.code === null && !end.stoppedBy) await remove();
    const timedOut = end.code === 124 && end.elapsedMs >= MCP_TERMINAL_TIMEOUT_S * 1000;
    const outcome = end.stoppedBy ?? (timedOut ? "timed_out" : exited ? "exited" : "failed");
    if (outcome === "failed") {
      const details = { workspaceId, code: end.code, stderr: refusal };
      log.warn({ event: "mcp_terminal_failed", outcome: "script_interrupted", ...details }, "terminal ended early");
    }
    return {
      outcome,
      code: end.code,
      stdout: output.stdout.head,
      stdoutBytes: Math.max(totals.stdout, output.stdout.total),
      stderr: output.stderr.head,
      stderrBytes: Math.max(totals.stderr, output.stderr.total),
    };
  }

  private async removeCage(name: string, workspaceId: string): Promise<void> {
    const stderr = await removeCage(this.docker, name);
    if (stderr !== null) {
      log.warn({ event: "mcp_terminal_remove_failed", workspaceId, cage: name, stderr }, "cage removal failed");
    }
  }

  /** Boot-time: removes the cages a crashed app left behind. */
  async sweepOrphans(): Promise<void> {
    const swept = await sweepCages(this.docker, CAGE_KIND, this.opts.volume());
    if ("failed" in swept) {
      log.warn(
        { event: "mcp_terminal_sweep_failed", step: swept.failed, stderr: swept.stderr },
        "could not remove orphaned MCP terminals",
      );
    } else if (swept.removed) {
      log.info({ event: "mcp_terminal_orphans_removed", count: swept.removed }, "removed orphaned MCP terminals");
    }
  }
}
