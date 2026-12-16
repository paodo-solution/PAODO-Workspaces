// Agent tool that runs a bash command in the workspace, streaming output live to the console panel
// and returning the combined output as the tool result.

import { StructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createLogger } from "../../infra/logger";
import { checkFreeSpace, RESERVED_FREE_BYTES } from "@/lib/infra/storage/diskSpace";
import type { StreamingExecFn, BackgroundExecFn, ExecConfig, OutputSinkFn } from "../interfaces";
import { ExecOutput } from "./execOutput";
import { egressBlockMessage, type EgressPolicy } from "./egressBlock";

const schema = z.object({
  command: z.string().describe("The command."),
  // Never part of the execution: the chat shows it in place of the command, and the command when it is missing.
  description: z
    .string()
    .optional()
    .describe(
      "A 5-10 word title of what the command does, in the user's language. " +
        "The user sees it instead of the command, so don't restate the command.",
    ),
  run_in_background: z.boolean().optional().describe("Run detached; returns its log file and pgid at once."),
});

// The egress note reads only stderr's last lines, where a failed command reports why it stopped,
// so a 403 in a failing test suite's earlier logs isn't taken for a refusal.
const EGRESS_TAIL_LINES = 20;

function stderrTail(output: ExecOutput): string {
  return output.stderrText().trimEnd().split("\n").slice(-EGRESS_TAIL_LINES).join("\n");
}

// Maps known stderr signatures to actionable user guidance appended to the tool result.
// Returns "" when stderr is empty so callers can filter it out cleanly.
function diagnoseStderr(stderr: string): string {
  const trimmed = stderr.trim();
  if (!trimmed) return "";
  let out = `[stderr]: ${trimmed}`;
  if (trimmed.includes("no matching entries in passwd file")) {
    // Never suggests removing the container: its writable layer holds every package installed here,
    // and the fault is repairable in place.
    out +=
      "\n[setup] The container cannot resolve its runtime user. This is a container-level fault, not something you can fix from the shell — report it to the workspace owner. Do NOT suggest deleting or recreating the container: that would erase every package installed in this workspace.";
  } else if (trimmed.includes("Permission denied")) {
    out +=
      "\n[permission] You run as a non-root user and cannot modify system paths (e.g. /etc, /root, /usr). For workspace files, check ownership; to install system packages use the apt_install tool instead of apt-get. If you are building from source, configure with --prefix=$HOME/.local — your home is writable and persists.";
  }
  return out;
}

export class ExecCommandTool extends StructuredTool<typeof schema> {
  name = "execute_command";
  description = `Run a bash command in /workspace as \`dev\`. Returns stdout, stderr and the exit code. A command that stays silent or runs too long is killed: run servers and long jobs with run_in_background.`;
  schema = schema;
  // Runner skips the WS tool_result_log broadcast for this tool — output already streams live.
  readonly suppressResultNotify = true;

  private readonly log = createLogger("execCommand");

  constructor(
    private readonly streamExec: StreamingExecFn,
    private readonly backgroundExec: BackgroundExecFn,
    private readonly broadcast: (msg: string) => void,
    private readonly execConfig: ExecConfig,
    private readonly workspaceDir: string,
    private readonly openOutputSink: OutputSinkFn,
    /** Read at failure time, so the note reflects the settings now, not at run start. */
    private readonly egressPolicy?: () => EgressPolicy | undefined,
  ) {
    super();
  }

  protected async _call(
    { command, run_in_background }: z.infer<typeof schema>,
    _runManager?: unknown,
    config?: RunnableConfig,
  ): Promise<string> {
    // A headroom gate, not a size check: a shell command declares no size, so only refuse when already full.
    const space = await checkFreeSpace(this.workspaceDir, 0, RESERVED_FREE_BYTES);
    if (!space.ok) {
      this.log.warn(
        { event: "exec_insufficient_storage", freeBytes: space.freeBytes },
        "command refused — low disk space",
      );
      return "Error: workspace is out of free disk space. Free up space (e.g. delete unneeded files) before running more commands.";
    }

    // Detached and fire-and-forget: the timeout and silence kills below must never reach a dev server.
    if (run_in_background) {
      try {
        const { taskId, logFile, pgid } = await this.backgroundExec(command);
        this.broadcast(
          JSON.stringify({ type: "stdout", data: `\n[background] started task ${taskId} → ${logFile}\n` }),
        );
        // Without a pgid the task is untracked; pkill on the command line is the agent's only handle on it.
        const stop = pgid !== undefined ? `kill -- -${pgid}` : "pkill -f '<part of the command>'";
        return (
          `Command running in background with task ID: ${taskId}\n` +
          `Output is being written to: ${logFile}\n` +
          `Read it with: tail -n 200 ${logFile}. Stop it with: ${stop}`
        );
      } catch (err) {
        return `Error: failed to start background command\n${String(err)}`;
      }
    }
    // The user's escape and the timeout/silence guards share one AbortController, which makes streamExec
    // kill the in-container process group.
    const userSignal = config?.signal;
    return new Promise<string>((resolve) => {
      // Bounded: output past the cap streams to a file in the container instead of this heap.
      const output = new ExecOutput(() => this.openOutputSink(randomUUID()));
      const startedAt = Date.now();
      let lastOutputAt = Date.now();
      let settled = false;
      const ctrl = new AbortController();

      const onUserAbort = () => killWith("Stopped by user.");

      const finish = (msg: string) => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        userSignal?.removeEventListener("abort", onUserAbort);
        // Every exit path lands here, so this is where the sink's `docker exec` drain is reliably closed.
        output.close();
        resolve(msg);
      };

      const killWith = (reason: string) => {
        if (settled) return;
        this.log.warn({ commandChars: command.length, reason }, "command killed");
        this.broadcast(JSON.stringify({ type: "stdout", data: `\n[killed] ${reason}\n` }));
        ctrl.abort(); // real kill: streamExec tears down the process group
        finish(`[killed] ${reason}`); // unblock the agent immediately
      };

      // The async disk check can outlive one 5s tick, so it is guarded against overlap.
      let diskCheckInFlight = false;

      // "Still running" every 5s for the first 30s of silence, then every 30s.
      let lastHeartbeatAt = 0;

      const heartbeat = setInterval(() => {
        const now = Date.now();
        const silentMs = now - lastOutputAt;
        const elapsedMs = now - startedAt;
        const elapsed = Math.round(elapsedMs / 1000);

        if (elapsedMs >= this.execConfig.maxTimeoutMs) {
          killWith(`Command killed after ${elapsed}s (max runtime exceeded).`);
          return;
        }
        if (silentMs >= this.execConfig.silenceTimeoutMs) {
          killWith(`Command killed after ${Math.round(silentMs / 1000)}s with no output.`);
          return;
        }
        if (silentMs >= 5_000) {
          const interval = silentMs < 30_000 ? 5_000 : 30_000;
          if (now - lastHeartbeatAt >= interval) {
            lastHeartbeatAt = now;
            this.broadcast(JSON.stringify({ type: "stdout", data: `⏳ still running... (${elapsed}s elapsed)\n` }));
          }
        }

        // Mid-run counterpart of the pre-flight check: a clone or build can fill the disk while running.
        if (!diskCheckInFlight) {
          diskCheckInFlight = true;
          checkFreeSpace(this.workspaceDir, 0, RESERVED_FREE_BYTES)
            .then((result) => {
              if (!result.ok) killWith("Command killed: workspace ran out of disk space.");
            })
            .catch((err) => this.log.warn({ err }, "disk-space check during command execution failed"))
            .finally(() => {
              diskCheckInFlight = false;
            });
        }
      }, 5_000);

      if (userSignal) {
        if (userSignal.aborted) onUserAbort();
        else userSignal.addEventListener("abort", onUserAbort, { once: true });
      }

      this.streamExec(["/bin/bash", "-c", command], {
        signal: ctrl.signal,
        onStdout: (text) => {
          if (settled) return;
          lastOutputAt = Date.now();
          output.append("stdout", text);
          this.broadcast(JSON.stringify({ type: "stdout", data: text }));
        },
        onStderr: (text) => {
          if (settled) return;
          lastOutputAt = Date.now();
          output.append("stderr", text);
          this.broadcast(JSON.stringify({ type: "stderr", data: text }));
        },
      })
        .then(({ code }) => {
          if (settled) return;
          this.broadcast(JSON.stringify({ type: "exec_done", exitCode: code }));
          // A leading Error line marks non-zero exits for the agent and the usage dashboard.
          const failed = typeof code === "number" && code !== 0;
          const errorLine = failed ? `Error: command exited with code ${code}` : "";
          // Over the cap the result is a preview plus the file path. The stderr diagnosis is added either
          // way, since it is our guidance and not in the saved file.
          const body = output.overflowed
            ? [output.overflowNotice(), diagnoseStderr(output.stderrText())]
            : [output.stdoutText().trim(), diagnoseStderr(output.stderrText())];
          const egressNote = failed ? egressBlockMessage(this.egressPolicy?.(), stderrTail(output), command) : "";
          const parts = [errorLine, ...body, egressNote].filter(Boolean);
          finish(parts.join("\n") || "Command executed successfully with no output.");
        })
        .catch((err) => {
          if (settled) return;
          // "Error:" prefix makes runner.classifyToolStatus mark it failed.
          finish(`Error: command execution failed\n${String(err)}`);
        });
    });
  }
}
