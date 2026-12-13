// drive_terminal: one bash command against a connected drive, in a throwaway cage (lib/infra/docker/
// driveSandbox.ts). Its mode mounts the workspace too, one side writable; access is read on every call.

import { StructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import path from "path";
import { getDrivesForWorkspace, isDriveWritable, resolveDriveDir } from "@/lib/drives/store";
import {
  diffDriveSnapshots,
  formatDriveChanges,
  formatPullReceipt,
  listChangedSince,
  snapshotDrive,
  type CopiedFiles,
  type DriveChanges,
  type DriveSnapshot,
} from "@/lib/drives/driveChanges";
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

// A link on the drive would bridge it to /workspace; the cage's seccomp profile keeps any from being made.
// push still mounts the drive by its own access, a second barrier behind the refusal in _call.
export function mountsFor(mode: DriveTerminalMode, driveWritable: boolean, workspaceId: string) {
  const workspace = (readOnly: boolean): CageWorkspaceMount => ({ id: workspaceId, readOnly });
  if (mode === "pull") return { readOnly: true, workspace: workspace(false) };
  if (mode === "push") return { readOnly: !driveWritable, workspace: workspace(true) };
  return { readOnly: !driveWritable, workspace: undefined };
}

/** Shows the few NUL bytes of mostly-text output as line breaks: find -print0 then lists one name per line. */
function nulAsNewline(buf: Buffer): { text: string; replaced: number } {
  let replaced = 0;
  const text = buf.toString("utf8").replace(/\0/g, () => {
    replaced += 1;
    return "\n";
  });
  return { text, replaced };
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

// One answer whether the drive is gone or its cage refused: the cause is the operator's, in the
// drive_terminal_not_started log, and Docker's text names host paths.
function notAccessible(driveName: string): string {
  return `Error: drive "${driveName}" is not accessible.`;
}

/** A reference the registry does not resolve, answered with the drives the agent can use instead. */
function notConnected(workspaceId: string, driveRef: string): string {
  const drives = getDrivesForWorkspace(workspaceId).map(
    (d) => `"${d.name}" (${isDriveWritable(d) ? "writable" : "read-only"})`,
  );
  const head = `Error: no drive "${driveRef}" is connected to this workspace`;
  return drives.length ? `${head}. Connected: ${drives.join(", ")}.` : `${head}; it has none.`;
}

/** What the app listed around a pull or a push; undefined inside when the listing failed. */
export type TransferReceipt =
  { mode: "pull"; copied: CopiedFiles | undefined } | { mode: "push"; changes: DriveChanges | undefined };

/** What the tool's text depends on besides the cage's result. */
export interface DriveTerminalCall {
  driveName: string;
  /** Whether the drive was mounted read-only for this call. */
  readOnly: boolean;
  mode?: DriveTerminalMode;
  receipt?: TransferReceipt;
}

const NO_OUTPUT = "Command succeeded with no output.";
const STOPPED = "[killed] Stopped by user.";

// A failure leads, so the agent reads it first and classifyToolStatus marks the call failed; the receipt follows,
// then the command's own output.
export function formatDriveTerminalResult(result: DriveCageResult, call: DriveTerminalCall): string {
  const { driveName, readOnly, mode = "explore", receipt } = call;
  const { outcome } = result;
  switch (outcome) {
    case "busy":
      return `Error: every drive sandbox stayed busy for ${DRIVE_TERMINAL_SLOT_WAIT_MS / 1000}s. Try again in a moment.`;
    case "aborted":
      return [STOPPED, ...receiptLines(receipt, driveName, true)].join("\n");
    case "not_started":
      return notAccessible(driveName);
    case "exited":
    case "timed_out":
    case "disk_full": {
      const failure = failureLine(outcome, result, driveName);
      const head = [...(failure ? [failure] : []), ...receiptLines(receipt, driveName, Boolean(failure))];
      const lines = [...head, ...outputLines(result, driveName, readOnly, mode)];
      return lines.length ? lines.join("\n") : NO_OUTPUT;
    }
    default:
      return unhandled(outcome);
  }
}

function receiptLines(receipt: TransferReceipt | undefined, driveName: string, failed: boolean): string[] {
  if (!receipt) return [];
  if (receipt.mode === "pull") return [formatPullReceipt(receipt.copied, failed)];
  return formatDriveChanges(driveName, receipt.changes, failed);
}

/** What a command that ran printed, with a note for each cut or refusal its output shows. */
function outputLines(result: DriveCageResult, driveName: string, readOnly: boolean, mode: DriveTerminalMode): string[] {
  const lines: string[] = [];
  // Binary output is dropped whole: it is noise in the agent's context, and it knows what to do instead.
  if (looksBinary(result.stdout)) {
    lines.push(`[binary output not shown (${formatOutputBytes(result.stdoutBytes)})]`);
  } else {
    const out = nulAsNewline(result.stdout);
    if (out.text) lines.push(out.text.replace(/\n$/, ""));
    if (result.stdoutBytes > result.stdout.length) {
      lines.push(
        `[output truncated: first ${formatOutputBytes(result.stdout.length)} of ` +
          `${formatOutputBytes(result.stdoutBytes)} shown]`,
      );
    }
    if (out.replaced > 0) lines.push(`[${out.replaced} null bytes shown as line breaks]`);
  }
  if (result.stderrBytes > 0) {
    const stderrRaw = nulAsNewline(result.stderr).text;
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
const TMP_NOTE = `[tmp] The sandbox's /tmp holds ${DRIVE_TERMINAL_TMP_SIZE.toUpperCase()}B; the server's disk is not full.`;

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

/** Why a command that ran did not end cleanly, as the result's first line; nothing for a clean exit. */
function failureLine(outcome: RanOutcome, result: DriveCageResult, driveName: string): string | undefined {
  switch (outcome) {
    case "disk_full":
      return (
        `Error: disk full. Under ${formatOutputBytes(RESERVED_FREE_BYTES)} free on the server: commands on writable ` +
        "drives are stopped, and a file being written when it stopped may be incomplete. Ask the user to free up space."
      );
    case "timed_out":
      return `Error: command stopped after ${DRIVE_TERMINAL_TIMEOUT_S}s, the sandbox's time limit.`;
    case "exited": {
      const { code } = result;
      if (code === 0) return undefined;
      if (code === 137) {
        return `Error: command killed, most likely out of memory (the sandbox has ${DRIVE_TERMINAL_MEMORY.toUpperCase()}B).`;
      }
      return `Error: command exited with code ${code} on drive "${driveName}".`;
    }
    default:
      return unhandled(outcome);
  }
}

/** A new outcome without a case narrows to `never` here, so it fails the build instead of the agent. */
function unhandled(outcome: never): never {
  throw new Error(`unhandled drive_terminal outcome: ${String(outcome)}`);
}

// Two transfers listing one side at once would each report the other's files, so they take turns: pulls into
// one workspace, pushes onto one drive. Explore lists nothing and runs at once.
const turns = new Map<string, Promise<void>>();

// Undefined when the signal fires before the task's turn: it leaves the queue at once and never runs. Once it
// runs, the task handles the signal itself, so a stopped transfer still reports what it copied.
function takeTurn<T>(side: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  let state: "waiting" | "running" | "left" = "waiting";
  const turn = (turns.get(side) ?? Promise.resolve()).then(() => {
    if (state === "left") return undefined;
    state = "running";
    return task();
  });
  const done = turn.then(
    () => undefined,
    () => undefined,
  );
  turns.set(side, done);
  void done.then(() => {
    if (turns.get(side) === done) turns.delete(side);
  });
  return new Promise<T | undefined>((resolve, reject) => {
    const leave = () => {
      if (state !== "waiting") return;
      state = "left";
      resolve(undefined);
    };
    if (signal?.aborted) leave();
    signal?.addEventListener("abort", leave, { once: true });
    turn.then(resolve, reject).finally(() => signal?.removeEventListener("abort", leave));
  });
}

export class DriveTerminalTool extends StructuredTool<typeof schema> {
  name = "drive_terminal";
  description = `Run a bash command on a shared drive, in a throwaway sandbox where the drive is the current directory (/drive).
Tools: ls, tree, find, rg (ripgrep), fdfind, grep, jq, head, wc, cp, python3 (standard library only). No rsync.
mode decides what else the sandbox sees:
- explore (default): the drive alone, to look around and search. Writable drives can be changed in place.
- pull: your workspace at /workspace, writable, and the drive read-only. Copy or extract into your workspace: cp -r reports /workspace/reports, jq '.items[] | select(.ok)' data.json > /workspace/ok.json.
- push: your workspace at /workspace, read-only, and the drive writable (writable drives only). Copy your results in: cp -r /workspace/out results.
Links cannot be created (ln, cp -s, a link inside a copied folder): copy real files, with cp -rL if needed.
pull ends with the files it copied into your workspace, push with the drive's files it added, overwrote or deleted; cp -r --update=none keeps existing ones. cp overwrites silently in explore. Changes to a drive are immediate and final, and other agents share it.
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
    if (!resolved) return notConnected(this.workspaceId, drive_name);
    if (!command.trim()) return "Error: command is empty";
    const writable = isDriveWritable(resolved.drive);
    if (mode === "push" && !writable) {
      return (
        `Error: drive "${resolved.drive.name}" is read-only for agents: nothing can be written to it, so push is ` +
        "refused. You can still read it in explore mode or copy from it with pull."
      );
    }
    const mounts = mountsFor(mode, writable, path.basename(this.workspaceDir));
    const run = async () => {
      // The PRD has an overwrite on a shared drive never pass silently, so a push lists the drive around its run.
      const before = mode === "push" ? await snapshotDrive(resolved.dir) : undefined;
      const startedAt = Date.now();
      const result = await this.sandbox.run(resolved.drive.id, command, { ...mounts, signal: config?.signal });
      return { result, receipt: await this.receipt(mode, result, resolved.dir, before, startedAt) };
    };
    const side = mode === "pull" ? `pull:${this.workspaceDir}` : `push:${resolved.drive.id}`;
    const turn = mode === "explore" ? await run() : await takeTurn(side, run, config?.signal);
    if (!turn) return STOPPED;
    const { result, receipt } = turn;
    return formatDriveTerminalResult(result, {
      driveName: resolved.drive.name,
      readOnly: mounts.readOnly,
      mode,
      receipt,
    });
  }

  // cp prints nothing when it succeeds, so the app lists what a transfer changed: the workspace's files changed
  // since a pull began, the drive before and after a push. Nothing for explore or a command that never ran.
  private async receipt(
    mode: DriveTerminalMode,
    result: DriveCageResult,
    driveDir: string,
    before: DriveSnapshot | undefined,
    startedAt: number,
  ): Promise<TransferReceipt | undefined> {
    if (mode === "explore" || result.outcome === "busy" || result.outcome === "not_started") return undefined;
    if (mode === "pull") return { mode, copied: await listChangedSince(this.workspaceDir, startedAt) };
    const after = before && (await snapshotDrive(driveDir));
    return { mode, changes: before && after ? diffDriveSnapshots(before, after) : undefined };
  }
}
