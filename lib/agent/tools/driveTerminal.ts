// drive_terminal: one bash command against a connected drive, in a throwaway cage (lib/infra/docker/
// driveSandbox.ts). Its mode mounts the workspace too, one side writable; access is read on every call.

import { StructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import path from "path";
import { isDriveWritable, resolveDriveDir } from "@/lib/drives/store";
import { diffDriveSnapshots, formatDriveChanges, snapshotDrive } from "@/lib/drives/driveChanges";
import type {
  CageWorkspaceMount,
  DriveCageOutcome,
  DriveCageResult,
  IDriveSandbox,
} from "@/lib/infra/docker/driveSandbox";
import { RESERVED_FREE_BYTES } from "@/lib/infra/storage/diskSpace";
import {
  DRIVE_TERMINAL_MEMORY,
  DRIVE_TERMINAL_SLOT_WAIT_MS,
  DRIVE_TERMINAL_TIMEOUT_S,
  DRIVE_TERMINAL_TMP_SIZE,
  MAX_INLINE_BYTES,
  formatOutputBytes,
} from "@/lib/infra/limits";

export const DRIVE_TERMINAL_MODES = ["explore", "pull", "push"] as const;
export type DriveTerminalMode = (typeof DRIVE_TERMINAL_MODES)[number];

const schema = z.object({
  drive_name: z.string().describe("Drive to run the command on, by name or id"),
  command: z.string().describe("The bash command to run, from the drive's root (/drive)"),
  mode: z
    .enum(DRIVE_TERMINAL_MODES)
    .optional()
    .describe(
      "explore (default): the drive alone. pull: your workspace mounted writable at /workspace, the drive read-only. push: your workspace read-only at /workspace, the drive writable (writable drives only).",
    ),
});

const NARROW_IT =
  "Narrow it with head, rg -l or a tighter path; to work on a whole file, copy it to /workspace in pull mode.";

// A link on the drive would bridge it to /workspace; the cage's seccomp profile keeps any from being made.
// push still mounts the drive by its own access, a second barrier behind the refusal in _call.
export function mountsFor(mode: DriveTerminalMode, driveWritable: boolean, workspaceId: string) {
  const workspace = (readOnly: boolean): CageWorkspaceMount => ({ id: workspaceId, readOnly });
  if (mode === "pull") return { readOnly: true, workspace: workspace(false) };
  if (mode === "push") return { readOnly: !driveWritable, workspace: workspace(true) };
  return { readOnly: !driveWritable, workspace: undefined };
}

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

// One answer whether the drive is gone, disconnected or its cage refused: the cause is the operator's,
// in the drive_terminal_not_started log, and Docker's text names host paths.
function notAccessible(driveName: string): string {
  return `Error: drive "${driveName}" is not accessible.`;
}

/** Turns a cage's result into the tool's text. Pure, so every note the agent can get is testable. */
export function formatDriveTerminalResult(
  result: DriveCageResult,
  driveName: string,
  readOnly: boolean,
  mode: DriveTerminalMode = "explore",
): string {
  const { outcome } = result;
  switch (outcome) {
    case "busy":
      return `Error: every drive sandbox stayed busy for ${DRIVE_TERMINAL_SLOT_WAIT_MS / 1000}s. Try again in a moment.`;
    case "aborted":
      return "[killed] Stopped by user.";
    case "not_started":
      return notAccessible(driveName);
    case "exited":
    case "timed_out":
    case "disk_full": {
      const end = endNote(outcome, result.code);
      const lines = [...outputLines(result, driveName, readOnly, mode), ...(end ? [end] : [])];
      return lines.length ? lines.join("\n") : "(no output)";
    }
    default:
      return unhandled(outcome);
  }
}

/** What a command that ran printed, with a note for each cut or refusal its output shows. */
function outputLines(result: DriveCageResult, driveName: string, readOnly: boolean, mode: DriveTerminalMode): string[] {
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
    const stderrRaw = stripNul(result.stderr).text;
    const cut =
      result.stderrBytes > result.stderr.length ? ` … (${formatOutputBytes(result.stderrBytes)} of stderr)` : "";
    lines.push(`[stderr]: ${stderrRaw.trim()}${cut}`);
    lines.push(...modeHints(stderrRaw, driveName, readOnly, mode));
    if (LINK_REFUSED.test(stderrRaw)) lines.push(LINK_NOTE);
    if (NO_SPACE.test(stderrRaw) && result.outcome !== "disk_full") lines.push(TMP_NOTE);
  }
  return lines;
}

// ln, cp and tar name the link they could not make; Python's os.symlink/os.link print `'a' -> 'b'`.
const LINK_REFUSED = /link[^\n]*operation not permitted|operation not permitted: '[^'\n]*' -> '/i;
const LINK_NOTE = "[links] drive_terminal cannot create links, anywhere: copy the file itself (cp -L follows links).";

// The server's disk keeps its reserve (a cage that ate it ends as disk_full), so a full device is the small /tmp.
const NO_SPACE = /no space left on device/i;
const TMP_NOTE =
  `[tmp] The sandbox's /tmp holds only ${DRIVE_TERMINAL_TMP_SIZE.toUpperCase()}B; the server's disk is not full. ` +
  "Put temporary files in your workspace in pull mode: sort -T /workspace, TMPDIR=/workspace/tmp.";

/** Points a command that hit the wrong side's access, or a missing /workspace, at the mode that fits. */
function modeHints(stderr: string, driveName: string, readOnly: boolean, mode: DriveTerminalMode): string[] {
  const readOnlyHit = /read-only file system/i.test(stderr);
  // Nothing is mounted there in explore mode, and the cage's root is read-only, so either error can show.
  if (mode === "explore" && stderr.includes("/workspace")) {
    return [
      "[workspace] Your workspace is not mounted in explore mode. Use mode pull to copy into it, or push to copy from it.",
    ];
  }
  if (readOnlyHit && mode === "push" && stderr.includes("/workspace")) {
    return ["[read-only] In push mode your workspace is read-only. To write into it, use mode pull."];
  }
  if (readOnlyHit && mode === "pull") {
    return [`[read-only] In pull mode drive "${driveName}" is read-only. To write to it, use mode push.`];
  }
  if (readOnlyHit && readOnly)
    return [`[read-only] Drive "${driveName}" is read-only for agents: no command can change it.`];
  return [];
}

type RanOutcome = Extract<DriveCageOutcome, "exited" | "timed_out" | "disk_full">;

/** Why a command that ran ended as it did; nothing for a clean exit. */
function endNote(outcome: RanOutcome, code: number | null): string | undefined {
  switch (outcome) {
    case "disk_full":
      return (
        `[disk full] Under ${formatOutputBytes(RESERVED_FREE_BYTES)} free on the server: commands on writable drives ` +
        "are stopped, and a file being written when it stopped may be incomplete. Ask the user to free up space."
      );
    case "timed_out":
      return `[killed] Command stopped after ${DRIVE_TERMINAL_TIMEOUT_S}s. ${NARROW_IT}`;
    case "exited":
      if (code === 137)
        return `[killed] Most likely out of memory (the sandbox has ${DRIVE_TERMINAL_MEMORY}). ${NARROW_IT}`;
      return code === 0 ? undefined : `[exit code ${code}]`;
    default:
      return unhandled(outcome);
  }
}

/** A new outcome without a case narrows to `never` here, so it fails the build instead of the agent. */
function unhandled(outcome: never): never {
  throw new Error(`unhandled drive_terminal outcome: ${String(outcome)}`);
}

// Push copies and cannot touch the workspace, so the agent deletes its local copy in a separate call.
const LOCAL_COPY_NOTE = "[local copy] Delete pushed files from your workspace with execute_command (rm).";

export class DriveTerminalTool extends StructuredTool<typeof schema> {
  name = "drive_terminal";
  description = `Run a bash command on a shared drive, in a throwaway sandbox where the drive is the current directory (/drive).
Tools: ls, tree, find, rg (ripgrep), fdfind, grep, jq, head, wc, cp, python3 (standard library only). No rsync.
mode decides what else the sandbox sees:
- explore (default): the drive alone, to look around and search. Writable drives can be changed in place.
- pull: your workspace at /workspace, writable, and the drive read-only. Copy or extract into your workspace: cp -r reports /workspace/reports, jq '.items[] | select(.ok)' data.json > /workspace/ok.json.
- push: your workspace at /workspace, read-only, and the drive writable (writable drives only). Copy your results in: cp -r /workspace/out results, then rm them from your workspace with execute_command.
Links cannot be created (ln, cp -s, a link inside a copied folder): copy real files, with cp -rL if needed.
push ends with the drive's files it overwrote or deleted; cp -r --update=none keeps existing ones. cp overwrites silently in explore. Changes to a drive are immediate and final, and other agents share it.
Every call starts fresh: no network, no installs, and nothing outside /drive and /workspace outlives the call (cd, /tmp, variables).
Output past ${MAX_INLINE_BYTES / 1000}KB is cut: narrow it with head, rg -l or a tighter path. Commands stop after ${DRIVE_TERMINAL_TIMEOUT_S}s.`;
  schema = schema;

  constructor(
    private readonly workspaceId: string,
    private readonly workspaceDir: string,
    private readonly sandbox: IDriveSandbox,
  ) {
    super();
  }

  protected async _call(
    { drive_name, command, mode = "explore" }: z.infer<typeof schema>,
    _runManager?: unknown,
    config?: RunnableConfig,
  ): Promise<string> {
    const resolved = resolveDriveDir(this.workspaceId, drive_name);
    if (!resolved) return notAccessible(drive_name);
    if (!command.trim()) return "Error: command is empty";
    const writable = isDriveWritable(resolved.drive);
    if (mode === "push" && !writable) {
      return `Error: drive "${resolved.drive.name}" is read-only for agents, so push is refused. Use pull to copy from it.`;
    }
    const mounts = mountsFor(mode, writable, path.basename(this.workspaceDir));
    // The PRD has an overwrite on a shared drive never pass silently, so a push lists the drive around its run.
    const before = mode === "push" ? await snapshotDrive(resolved.dir) : undefined;
    const result = await this.sandbox.run(resolved.drive.id, command, { ...mounts, signal: config?.signal });
    const text = formatDriveTerminalResult(result, resolved.drive.name, mounts.readOnly, mode);
    if (mode !== "push" || result.outcome === "busy" || result.outcome === "not_started") return text;
    const after = before && (await snapshotDrive(resolved.dir));
    const changes = before && after ? diffDriveSnapshots(before, after) : undefined;
    // Only after a clean push: a failed one may have copied part of the files, and their originals must stay.
    const clean = result.outcome === "exited" && result.code === 0;
    const wrote = !changes || changes.created > 0 || changes.overwritten.length > 0;
    const reminder = clean && wrote ? [LOCAL_COPY_NOTE] : [];
    return [text, ...formatDriveChanges(resolved.drive.name, changes), ...reminder].join("\n");
  }
}
