// Where an MCP server's code runs: a throwaway cage that sees only that server's folder, read-only, and reaches
// only the credential proxy, or nothing while its internet access is off. One session is one cage; it answers calls over stdin and stdout until it is closed.
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { randomUUID } from "crypto";
import { createLogger } from "../logger";
import {
  MCP_SERVER_CLOSE_GRACE_MS,
  MCP_SERVER_CPUS,
  MCP_SERVER_LOAD_TIMEOUT_MS,
  MCP_SERVER_MAX_LIFETIME_S,
  MCP_SERVER_MEMORY,
  MCP_SERVER_PIDS,
  MCP_SERVER_SLOT_WAIT_MS,
  MCP_SERVER_TERM_GRACE_S,
  MCP_SERVER_TMP_SIZE,
  MCP_TOOL_MAX_ERROR_CHARS,
  MCP_TOOL_MAX_RESULT_BYTES,
  MCP_TOOL_TIMEOUT_MS,
  STDERR_SAMPLE_BYTES,
} from "../limits";
import { mcpServerContentSubpath } from "../paths";
import { cageArgs, isDockerRefusal, mountableId, removeCage, StreamHead, sweepCages, volumeMount } from "./cage";
import type { Slots } from "../slots";
import { asText, asTextArray, LineReader, messageLine, parseCageMessage } from "./cageMessages";
import { MCP_TRUST_SETUP } from "./containerCredentials";
import type { IDockerClient } from "./dockerClient";
import { LAUNCHER, SERVER_MOUNT, type LauncherCall, type LauncherMessage } from "./mcpServerLauncher";

const log = createLogger("mcpServerSandbox");

const CAGE_KIND = "mcp-server";
// A full answer, its envelope, and room for JSON escapes the launcher adds.
const MAX_LINE_BYTES = MCP_TOOL_MAX_RESULT_BYTES + 4_096;

// busy: no cage freed up in time. not_started: Docker refused it. load_failed: run.ts does not load, and the message
// is Node's own. load_timed_out: it never finished loading.
export type OpenFailure = "busy" | "aborted" | "not_started" | "load_failed" | "load_timed_out";

export class McpServerOpenError extends Error {
  constructor(
    readonly reason: OpenFailure,
    message: string,
  ) {
    super(message);
    this.name = "McpServerOpenError";
  }
}

// By name: the sandbox is shared through `global`, so its errors can come from another bundle's copy of the class,
// which instanceof does not recognise.
export const isOpenError = (err: unknown): err is McpServerOpenError =>
  err instanceof Error && err.name === "McpServerOpenError";

// error: the tool threw, with its message. interrupted: the cage went away while the call ran, for another call's
// sake or on its own, so whether the tool finished is unknown.
export type ToolOutcome =
  | { outcome: "result"; result: unknown }
  | { outcome: "error"; error: string }
  | { outcome: "timed_out" | "aborted" | "interrupted" | "out_of_memory" };

export interface IMcpServerSession {
  /** The functions run.ts exports, by name. */
  readonly functions: ReadonlySet<string>;
  /** False once the cage is gone: open another session for the next call. */
  readonly alive: boolean;
  call(tool: string, args: unknown): Promise<ToolOutcome>;
  /** Resolves once the cage is gone. */
  close(): Promise<void>;
}

export interface IMcpServerSandbox {
  /** `folder` is one folder of the MCP servers' root: a server's id, or a candidate for `serverId` being checked. */
  open(folder: string, signal?: AbortSignal, serverId?: string): Promise<IMcpServerSession>;
}

export interface McpServerSandboxOptions {
  image: string;
  /** Read per cage: the volume accessor throws when unconfigured. */
  volume: () => string;
  slots: Slots;
  seccompProfile: () => string;
  /** The server's way out, or null while its internet access is off. Rejects when it cannot be set up. */
  connect: (serverId: string) => Promise<McpServerEgress | null>;
}

/** A cage's only route: its server's own network, where the credential proxy is. */
export interface McpServerEgress {
  network: string;
  env: Record<string, string>;
  /** Called once the cage is gone. */
  release(): void;
}

const RUN_LAUNCHER = ["node", "--input-type=module", "-e", LAUNCHER];

/** The whole `docker run` argv for one MCP server cage. */
export function mcpServerCageArgs(spec: {
  name: string;
  image: string;
  volume: string;
  folder: string;
  seccompProfile: string;
  egress?: Pick<McpServerEgress, "network" | "env">;
}): string[] {
  const { folder, egress, ...cage } = spec;
  return cageArgs({
    ...cage,
    kind: CAGE_KIND,
    labels: [`com.paodo.mcp-server-id=${folder}`],
    mounts: [volumeMount(spec.volume, SERVER_MOUNT, mcpServerContentSubpath(mountableId(folder)), true)],
    workdir: SERVER_MOUNT,
    memory: MCP_SERVER_MEMORY,
    cpus: MCP_SERVER_CPUS,
    pids: MCP_SERVER_PIDS,
    tmpSize: MCP_SERVER_TMP_SIZE,
    interactive: true,
    timeoutS: MCP_SERVER_MAX_LIFETIME_S,
    termGraceS: MCP_SERVER_TERM_GRACE_S,
    ...egress,
    command: egress ? ["sh", "-c", MCP_TRUST_SETUP, "sh", ...RUN_LAUNCHER] : RUN_LAUNCHER,
  });
}

interface PendingCall {
  settle(outcome: ToolOutcome): void;
  timer: NodeJS.Timeout;
}

/** Shapes from the cage are checked: its code can write anything on the stream. */
function parseMessage(line: string): LauncherMessage | null {
  const message = parseCageMessage(line);
  if (!message) return null;
  const { type, id, functions } = message;
  const error = asText(message.error).slice(0, MCP_TOOL_MAX_ERROR_CHARS);
  if (type === "ready" && Array.isArray(functions)) return { type, functions: asTextArray(functions) };
  if (type === "load_failed") return { type, error };
  if (type === "result" && typeof id === "number") return { type, id, result: message.result };
  if (type === "error" && typeof id === "number") return { type, id, error };
  return null;
}

class McpServerSession implements IMcpServerSession {
  functions: ReadonlySet<string> = new Set();
  alive = true;
  /** Docker never started the cage. */
  refused = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly stderr = new StreamHead(STDERR_SAMPLE_BYTES);
  private nextId = 1;
  private stopping = false;
  private onLoaded: ((message: LauncherMessage | null) => void) | undefined;
  private readonly gone: Promise<void>;

  constructor(
    private readonly proc: ChildProcessWithoutNullStreams,
    private readonly folder: string,
    private readonly remove: () => Promise<void>,
    release: () => void,
    private readonly signal?: AbortSignal,
  ) {
    const lines = new LineReader(
      MAX_LINE_BYTES,
      (line) => this.receive(line),
      () => this.stopFlood(),
      (err) =>
        log.warn({ event: "mcp_server_message_dropped", outcome: "message_ignored", folder, err }, "bad message"),
    );
    proc.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => this.stderr.push(chunk));
    // A cage that is going away breaks its pipes; the close event below is what reports it.
    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream.on("error", () => {});
    const onAbort = () => this.stop("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    this.gone = new Promise((resolve) => {
      let ended = false;
      const end = async (code: number | null) => {
        if (ended) return;
        ended = true;
        this.refused = !this.stopping && (code === null || isDockerRefusal(code, this.stderrText));
        signal?.removeEventListener("abort", onAbort);
        this.settleAll(code === 137 && !this.stopping ? "out_of_memory" : "interrupted");
        // A client killed by the app leaves its cage running, or created and never started.
        if (this.stopping || code === null) await this.remove();
        release();
        resolve();
      };
      proc.on("close", (code) => void end(code));
      proc.on("error", () => void end(null));
    });
    if (signal?.aborted) onAbort();
  }

  /** What run.ts answered once loaded, or null when the cage ended first. */
  loaded(): Promise<LauncherMessage | null> {
    return new Promise((resolve) => {
      if (!this.alive) return resolve(null);
      this.onLoaded = resolve;
    });
  }

  get stderrText(): string {
    return this.stderr.head.toString();
  }

  call(tool: string, args: unknown): Promise<ToolOutcome> {
    if (!this.alive) return Promise.resolve({ outcome: this.signal?.aborted ? "aborted" : "interrupted" });
    const id = this.nextId++;
    return new Promise((settle) => {
      // A tool can block the whole process, so the only sure way to stop one is to stop the cage.
      const timer = setTimeout(() => {
        this.settle(id, { outcome: "timed_out" });
        this.stop("interrupted");
      }, MCP_TOOL_TIMEOUT_MS);
      this.pending.set(id, { settle, timer });
      this.proc.stdin.write(messageLine({ id, tool, args } satisfies LauncherCall));
    });
  }

  async close(): Promise<void> {
    if (this.alive) {
      this.alive = false;
      this.proc.stdin.end();
      const timer = setTimeout(() => this.stop("interrupted"), MCP_SERVER_CLOSE_GRACE_MS);
      await this.gone;
      clearTimeout(timer);
    }
    await this.gone;
  }

  /** Ends the cage now. Calls still running are settled at once: nobody waits for Docker to clean up. */
  stop(outcome: "aborted" | "interrupted"): void {
    if (this.stopping) return;
    this.stopping = true;
    this.settleAll(outcome);
    this.proc.kill("SIGKILL");
  }

  private settle(id: number, outcome: ToolOutcome): void {
    const call = this.pending.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(id);
    call.settle(outcome);
  }

  private settleAll(outcome: "aborted" | "interrupted" | "out_of_memory"): void {
    this.alive = false;
    for (const id of [...this.pending.keys()]) this.settle(id, { outcome });
    this.onLoaded?.(null);
  }

  /** The launcher never writes a line past the ceiling: the server's code is flooding the stream. */
  private stopFlood(): void {
    if (this.stopping) return;
    log.warn({ event: "mcp_server_output_flood", outcome: "cage_stopped", folder: this.folder }, "output flood");
    this.stop("interrupted");
  }

  private receive(line: string): void {
    const message = parseMessage(line);
    if (!message) return;
    if (message.type === "result") this.settle(message.id, { outcome: "result", result: message.result });
    else if (message.type === "error") this.settle(message.id, { outcome: "error", error: message.error });
    else {
      if (message.type === "ready" && this.onLoaded) this.functions = new Set(message.functions);
      this.onLoaded?.(message);
      this.onLoaded = undefined;
    }
  }
}

export class McpServerSandbox implements IMcpServerSandbox {
  constructor(
    private readonly docker: IDockerClient,
    private readonly opts: McpServerSandboxOptions,
  ) {}

  async open(folder: string, signal?: AbortSignal, serverId = folder): Promise<IMcpServerSession> {
    const { slots } = this.opts;
    if (!(await slots.acquire(MCP_SERVER_SLOT_WAIT_MS, signal))) {
      if (signal?.aborted) throw new McpServerOpenError("aborted", "Stopped.");
      log.warn({ event: "mcp_server_busy", outcome: "cage_not_started", folder, inUse: slots.inUse }, "no free cage");
      throw new McpServerOpenError("busy", "No MCP server sandbox freed up in time.");
    }
    let session: McpServerSession;
    let egress: McpServerEgress | null = null;
    const release = () => {
      egress?.release();
      slots.release();
    };
    try {
      egress = await this.opts.connect(serverId);
      session = this.start(folder, egress, release, signal);
    } catch (err) {
      release();
      throw this.notStarted(folder, err instanceof Error ? err.message : String(err));
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      session.stop("interrupted");
    }, MCP_SERVER_LOAD_TIMEOUT_MS);
    const message = await session.loaded();
    clearTimeout(timer);
    if (message?.type === "ready") return session;

    await session.close();
    if (message?.type === "load_failed") throw new McpServerOpenError("load_failed", message.error);
    if (signal?.aborted) throw new McpServerOpenError("aborted", "Stopped.");
    if (timedOut) throw new McpServerOpenError("load_timed_out", "run.ts did not finish loading.");
    if (session.refused) throw this.notStarted(folder, session.stderrText);
    throw new McpServerOpenError("load_failed", "run.ts stopped while loading.");
  }

  private start(
    folder: string,
    egress: McpServerEgress | null,
    release: () => void,
    signal?: AbortSignal,
  ): McpServerSession {
    const name = `paodo-mcp-${randomUUID()}`;
    const args = mcpServerCageArgs({
      name,
      image: this.opts.image,
      volume: this.opts.volume(),
      folder,
      seccompProfile: this.opts.seccompProfile(),
      ...(egress ? { egress: { network: egress.network, env: egress.env } } : {}),
    });
    const proc = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const remove = async () => {
      const stderr = await removeCage(this.docker, name);
      if (stderr !== null) {
        log.warn({ event: "mcp_server_remove_failed", folder, cage: name, stderr }, "cage removal failed");
      }
    };
    return new McpServerSession(proc, folder, remove, release, signal);
  }

  private notStarted(folder: string, stderr: string): McpServerOpenError {
    log.warn({ event: "mcp_server_not_started", outcome: "cage_not_started", folder, stderr }, "cage not started");
    return new McpServerOpenError("not_started", "The MCP server's sandbox could not start.");
  }

  /** Boot-time: removes the cages a crashed app left behind. */
  async sweepOrphans(): Promise<void> {
    const swept = await sweepCages(this.docker, CAGE_KIND, this.opts.volume());
    if ("failed" in swept) {
      log.warn(
        { event: "mcp_server_sweep_failed", step: swept.failed, stderr: swept.stderr },
        "could not remove orphaned MCP server cages",
      );
    } else if (swept.removed) {
      log.info({ event: "mcp_server_orphans_removed", count: swept.removed }, "removed orphaned MCP server cages");
    }
  }
}
