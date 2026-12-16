// Lexical path normalization for the paths agent tools accept (workspace_history). Host-side volume access
// goes through lib/files/rootedFs.ts, which never follows a link.

import path from "path";

// The container's name for the workspace root. The agent uses /workspace paths in shell commands, so tools
// accept them too.
const CONTAINER_ROOT = "/workspace";

// Trims CONTAINER_ROOT off a normalized path ("" for the root itself), or null if it lies elsewhere.
// Normalization has already collapsed "..", and "/workspacefoo" fails the segment boundary.
function trimContainerRoot(normalized: string): string | null {
  if (normalized === CONTAINER_ROOT) return "";
  if (!normalized.startsWith(`${CONTAINER_ROOT}/`)) return null;
  return normalized.slice(CONTAINER_ROOT.length + 1).replace(/\/+$/, "");
}

export function normalizeRelpath(filePath: string): string | null {
  const normalized = path.posix.normalize(filePath);
  // "" means the caller named the workspace root, which is a directory, never a file.
  if (normalized.startsWith("/")) return trimContainerRoot(normalized) || null;
  // A trailing slash is dropped: `dir/` names the same entry as `dir`, and rootedFs refuses an empty segment.
  return normalized.startsWith("..") ? null : normalized.replace(/\/+$/, "");
}
