// The platform's per-run snapshots, read in-process so the versioning git-dir stays out of the agent's reach.
// No sha lists them; a sha shows its diff; sha + restore is a signal the runner applies (buildTools.ts).

import { StructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { normalizeRelpath } from "../pathUtils";
import { toolError } from "../toolUtils";
import type { IWorkspaceVersionReader, VersionStat } from "../../infra/interfaces";

const SHA = /^[0-9a-fA-F]{4,40}$/;
const MAX_FILES_PER_VERSION = 6;
const SNAPSHOTS_PER_PAGE = 20;
const MAX_DIFF_LINES = 400;

const schema = z.object({
  sha: z.string().optional().describe("A snapshot from the list."),
  path: z.string().optional().describe("Limit to one file or folder."),
  offset: z.number().int().min(0).optional().describe("Skip this many entries (list) or lines (diff), to page."),
  restore: z.boolean().optional().describe("Roll the workspace files back to sha."),
});

function churn(add: number, del: number): string {
  // Binary files report -1 for both (git emits "-" in numstat).
  if (add < 0 || del < 0) return "binary";
  return `+${add}/-${del}`;
}

function formatVersion(v: VersionStat): string {
  const nf = v.files.length;
  // (current) rides on the sha so it modifies the identity, never the free-text subject.
  const id = v.current ? `${v.sha} (current)` : v.sha;
  const header = `${id}  ${v.age}  ${nf} file${nf === 1 ? "" : "s"} ${churn(v.totalAdd, v.totalDel)}  ${v.subject}`;
  const shown = v.files.slice(0, MAX_FILES_PER_VERSION).map((f) => `  ${f.path}  ${churn(f.add, f.del)}`);
  const more = nf - MAX_FILES_PER_VERSION;
  if (more > 0) shown.push(`  …+${more} more file${more === 1 ? "" : "s"}`);
  return [header, ...shown].join("\n");
}

// Newest first, one page at a time; the footer names the offset of the next page.
function formatOverview(versions: VersionStat[], offset = 0): string {
  if (versions.length === 0) return "No snapshots yet.";
  const page = versions.slice(offset, offset + SNAPSHOTS_PER_PAGE);
  if (page.length === 0) return `No snapshots at offset ${offset}: there are ${versions.length}.`;
  const blocks = page.map(formatVersion);
  const older = versions.length - offset - page.length;
  if (older > 0) blocks.push(`… ${older} older snapshot${older === 1 ? "" : "s"}: offset ${offset + page.length}`);
  return blocks.join("\n\n");
}

function scopeToPath(versions: VersionStat[], relpath: string): VersionStat[] {
  return versions
    .map((v) => {
      const files = v.files.filter((f) => f.path === relpath || f.path.startsWith(`${relpath}/`));
      const totalAdd = files.reduce((s, f) => s + (f.add > 0 ? f.add : 0), 0);
      const totalDel = files.reduce((s, f) => s + (f.del > 0 ? f.del : 0), 0);
      return { ...v, files, totalAdd, totalDel };
    })
    .filter((v) => v.files.length > 0);
}

// Strips git's per-file boilerplate but keeps @@ headers and +/- lines, then pages by offset and reports
// the visible range against the total.
function formatDetail(raw: string, offset = 0): string {
  const out: string[] = [];
  for (const line of raw.split("\n")) {
    if (/^diff --git /.test(line)) {
      // Replace the noisy "diff --git a/x b/x" with just the file path as a section header.
      const m = line.match(/ b\/(.+)$/);
      out.push(m ? m[1] : line);
      continue;
    }
    if (/^(index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename )/.test(line)) continue;
    out.push(line);
  }
  // Drop leading blank lines left by the stripped commit header, and the trailing blank git's
  // final newline leaves, so neither inflates the line count nor shows as empty paged output.
  while (out.length && out[0].trim() === "") out.shift();
  while (out.length && out[out.length - 1].trim() === "") out.pop();

  const total = out.length;
  if (total === 0) return "";
  const start = Math.min(Math.max(0, offset), total);
  const end = Math.min(start + MAX_DIFF_LINES, total);
  const slice = out.slice(start, end);
  if (slice.length === 0)
    return `No diff lines at offset ${start}: this diff has ${total} line${total === 1 ? "" : "s"}.`;
  // Footer only when something is hidden (paged in from the start, or more remains).
  if (start > 0 || end < total) {
    slice.push(`… showing lines ${start + 1}-${end} of ${total}. Page with offset, or narrow with path.`);
  }
  return slice.join("\n");
}

export class WorkspaceHistoryTool extends StructuredTool<typeof schema> {
  name = "workspace_history";
  description =
    "The workspace's automatic snapshots, also shown to the user. Without sha: list them, newest first, the live one " +
    "marked (current). With sha: its diff. With sha and restore: roll the files back to it; external effects are not undone.";
  schema = schema;

  constructor(
    private readonly workspaceId: string,
    private readonly workspaceDir: string,
    private readonly versioning: IWorkspaceVersionReader,
  ) {
    super();
  }

  protected async _call({ sha, path, offset, restore }: z.infer<typeof schema>): Promise<string> {
    if (sha !== undefined && !SHA.test(sha)) return "Error: invalid sha: pass one from the list (no sha).";
    if (restore) return this.restoreAck(sha, path);

    let relpath: string | undefined;
    if (path !== undefined) {
      const normalized = normalizeRelpath(path);
      if (normalized === null) return "Error: path is outside the workspace";
      relpath = normalized;
    }

    try {
      if (sha === undefined) {
        const versions = await this.versioning.versionStats(this.workspaceId, this.workspaceDir);
        return formatOverview(relpath ? scopeToPath(versions, relpath) : versions, offset);
      }
      const raw = await this.versioning.versionDiff(this.workspaceId, this.workspaceDir, sha, { path: relpath });
      if (raw.trim() === "") return "No changes in this snapshot (or unknown sha / path).";
      return formatDetail(raw, offset);
    } catch (err: unknown) {
      return toolError(err);
    }
  }

  // Only an ack: the runner restores after the turn commits, and only on an ok result like this one.
  private restoreAck(sha: string | undefined, path: string | undefined): string {
    if (sha === undefined) return "Error: restore needs a sha from the list.";
    if (path !== undefined) return "Error: restore rolls back every file; it takes no path.";
    return `Restoring the workspace files to snapshot ${sha}. Files only: external side effects are not undone.`;
  }
}
