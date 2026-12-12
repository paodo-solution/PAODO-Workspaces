// drive_terminal: one bash command against a connected drive, in a throwaway cage (lib/infra/docker/
// driveSandbox.ts). Read-only unless the drive is writable, read from the registry on every call.

import { StructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import { isDriveWritable, resolveDriveDir } from "@/lib/drives/store";
import type { DriveCageResult, IDriveSandbox } from "@/lib/infra/docker/driveSandbox";
import { RESERVED_FREE_BYTES } from "@/lib/infra/storage/diskSpace";
import {
  DRIVE_TERMINAL_FILE_MAX_BYTES,
  DRIVE_TERMINAL_MEMORY,
  DRIVE_TERMINAL_SLOT_WAIT_MS,
  DRIVE_TERMINAL_TIMEOUT_S,
  MAX_INLINE_BYTES,
  formatOutputBytes,
} from "@/lib/infra/limits";

const schema = z.object({
  drive_name: z.string().describe("Drive to run the command on, by name or id"),
  command: z.string().describe("The bash command to run, from the drive's root (/drive)"),
});

const NARROW_IT = "Narrow it with head, rg -l or a tighter path; to work on a whole file, copy it with drive_download.";

/** Drops the few NUL bytes of mostly-text output (find -print0) rather than refusing it. */
function stripNul(buf: Buffer): { text: string; removed: number } {
  const parts: Buffer[] = [];
  let removed = 0;
  let start = 0;
  for (let at = buf.indexOf(0); at !== -1; at = buf.indexOf(0, start)) {
    parts.push(buf.subarray(start, at));
    removed += 1;
    start = at + 1;
  }
  parts.push(buf.subarray(start));
  return { text: Buffer.concat(parts).toString("utf8"), removed };
}

// Bytes sampled, and the share of them that must be control or invalid UTF-8, for output to count as binary.
const BINARY_SAMPLE_BYTES = 8_000;
const BINARY_SHARE = 0.3;

/** A share rather than any NUL, so mostly-text output with a few NULs (find -print0) still reads as text. */
function looksBinary(buf: Buffer): boolean {
  const chars = [...buf.subarray(0, BINARY_SAMPLE_BYTES).toString("utf8")];
  if (!chars.length) return false;
  const odd = chars.filter((ch) => {
    const code = ch.codePointAt(0)!;
    return code === 0xfffd || (code < 32 && code !== 9 && code !== 10 && code !== 13);
  }).length;
  return odd / chars.length > BINARY_SHARE;
}

// Docker names a missing volume-subpath in its refusal; the agent only needs to know the drive is gone.
function notStartedMessage(driveName: string, stderr: string): string {
  if (/no such file or directory|does not exist|not found/i.test(stderr)) {
    return `Error: drive "${driveName}" was not found (it may just have been deleted).`;
  }
  return `Error: the drive sandbox could not start: ${stderr.trim() || "unknown error"}`;
}

/** Turns a cage's result into the tool's text. Pure, so every note the agent can get is testable. */
export function formatDriveTerminalResult(result: DriveCageResult, driveName: string, readOnly: boolean): string {
  if (result.outcome === "busy") {
    return `Error: every drive sandbox stayed busy for ${DRIVE_TERMINAL_SLOT_WAIT_MS / 1000}s. Try again in a moment.`;
  }
  if (result.outcome === "aborted") return "[killed] Stopped by user.";
  const stderrRaw = stripNul(result.stderr).text;
  if (result.outcome === "not_started") return notStartedMessage(driveName, stderrRaw);

  const lines: string[] = [];
  // Binary output is dropped whole: it is noise in the agent's context, and it knows what to do instead.
  if (looksBinary(result.stdout)) {
    lines.push(`[binary output not shown (${formatOutputBytes(result.stdoutBytes)})]`);
  } else {
    const out = stripNul(result.stdout);
    if (out.text) lines.push(out.text.replace(/\n$/, ""));
    if (result.stdoutBytes > result.stdout.length) {
      lines.push(
        `[output truncated: showing the first ${formatOutputBytes(result.stdout.length)} of ` +
          `${formatOutputBytes(result.stdoutBytes)}. ${NARROW_IT}]`,
      );
    }
    if (out.removed > 0) lines.push(`[${out.removed} null bytes removed]`);
  }
  if (result.stderrBytes > 0) {
    const cut =
      result.stderrBytes > result.stderr.length ? ` … (${formatOutputBytes(result.stderrBytes)} of stderr)` : "";
    lines.push(`[stderr]: ${stderrRaw.trim()}${cut}`);
    if (readOnly && /read-only file system/i.test(stderrRaw)) {
      lines.push(`[read-only] Drive "${driveName}" is read-only for agents: no command can change it.`);
    }
    if (/file size limit exceeded/i.test(stderrRaw)) {
      lines.push(
        `[limit] A file written by drive_terminal is cut at ${formatOutputBytes(DRIVE_TERMINAL_FILE_MAX_BYTES)}.`,
      );
    }
  }
  if (result.outcome === "disk_full") {
    lines.push(
      `[disk full] Under ${formatOutputBytes(RESERVED_FREE_BYTES)} free on the server: commands on writable drives ` +
        "are stopped. Ask the user to free up space.",
    );
  } else if (result.outcome === "timed_out") {
    lines.push(`[killed] Command stopped after ${DRIVE_TERMINAL_TIMEOUT_S}s. ${NARROW_IT}`);
  } else if (result.code === 137) {
    lines.push(`[killed] Most likely out of memory (the sandbox has ${DRIVE_TERMINAL_MEMORY}). ${NARROW_IT}`);
  } else if (result.code !== 0) {
    lines.push(`[exit code ${result.code}]`);
  }
  return lines.length ? lines.join("\n") : "(no output)";
}

export class DriveTerminalTool extends StructuredTool<typeof schema> {
  name = "drive_terminal";
  description = `Run a bash command on a shared drive, in a throwaway sandbox where the drive is the current directory (/drive).
Use it to explore and search a drive: ls, tree, find, rg (ripgrep), fdfind, grep, jq, head, wc, python3 (standard library only).
Every call starts fresh: no network, no installs, your workspace is not mounted, and nothing outside /drive outlives the call (cd, /tmp, variables).
Read-only drives refuse any change; on a writable drive, changes (mv, rm, sed -i) are immediate and final, and a file it writes is capped at ${DRIVE_TERMINAL_FILE_MAX_BYTES / 1024 / 1024}MB.
Output past ${MAX_INLINE_BYTES / 1000}KB is cut: narrow it with head, rg -l or a tighter path. Commands stop after ${DRIVE_TERMINAL_TIMEOUT_S}s.
To work on a file in your workspace, copy it there with drive_download.`;
  schema = schema;

  constructor(
    private readonly workspaceId: string,
    private readonly sandbox: IDriveSandbox,
  ) {
    super();
  }

  protected async _call(
    { drive_name, command }: z.infer<typeof schema>,
    _runManager?: unknown,
    config?: RunnableConfig,
  ): Promise<string> {
    const resolved = resolveDriveDir(this.workspaceId, drive_name);
    if (!resolved) return `Error: no drive named "${drive_name}" is connected to this workspace`;
    if (!command.trim()) return "Error: command is empty";
    const readOnly = !isDriveWritable(resolved.drive);
    const result = await this.sandbox.run(resolved.drive.id, command, { readOnly, signal: config?.signal });
    return formatDriveTerminalResult(result, resolved.drive.name, readOnly);
  }
}
