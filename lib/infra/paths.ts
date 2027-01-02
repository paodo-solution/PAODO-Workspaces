// Single source of truth for the workspaces root directory; override with WORKSPACES_ROOT env var in production.
import path from "path";
export const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT ?? path.resolve(process.cwd(), "data");

// Durable agent home, so installs survive container recreation; dot-prefixed to never look like a workspace.
export const HOMES_DIR_NAME = ".homes";

/** The workspace registry, captured in the database archive beside the rows it indexes. */
export const workspaceRegistryFile = (root: string = WORKSPACES_ROOT): string => path.join(root, ".workspaces.json");

/** The deployment-wide agent connection graph, read at startup and rewritten on every edit. */
export const workspaceGraphFile = (root: string = WORKSPACES_ROOT): string => path.join(root, ".workspace-graph.json");

/** The shared-drive registry and its workspace connections, siblings of the workspace registry. */
export const drivesRegistryFile = (root: string = WORKSPACES_ROOT): string => path.join(root, ".drives.json");
export const driveConnectionsFile = (root: string = WORKSPACES_ROOT): string =>
  path.join(root, ".drive-connections.json");

// Root holding every drive's content, one `<driveId>/` subdir each. Mounted only into a drive_terminal
// cage, one drive at a time (driveContentSubpath), never into a workspace container.
export const drivesContentDir = (root: string = WORKSPACES_ROOT): string => path.join(root, ".drives");

/** One drive's content relative to the volume root, the form the volume-subpath mount needs. */
export const driveContentSubpath = (driveId: string): string => `.drives/${driveId}`;

/** The MCP server registry, and the root holding each server's files in one `<id>/` subdir. */
export const mcpServersRegistryFile = (root: string = WORKSPACES_ROOT): string => path.join(root, ".mcp-servers.json");
export const mcpServersContentDir = (root: string = WORKSPACES_ROOT): string => path.join(root, ".mcp-servers");
/** One server's files relative to the volume root, the form the volume-subpath mount needs. */
export const mcpServerContentSubpath = (id: string): string => `.mcp-servers/${id}`;
/** Which workspaces each MCP server is linked to. */
export const mcpServerConnectionsFile = (root: string = WORKSPACES_ROOT): string =>
  path.join(root, ".mcp-server-connections.json");

/** Durable `/home/dev` for one workspace. Relative form is what the volume-subpath mount needs. */
export const workspaceHomeSubpath = (workspaceId: string): string => `${HOMES_DIR_NAME}/${workspaceId}`;

// `root` defaults to the live WORKSPACES_ROOT; tooling that reads a root other than this process's
// (archiving, tests) passes it explicitly rather than rewriting the returned path.
export const workspaceHomeDir = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  path.join(root, HOMES_DIR_NAME, workspaceId);

/** Receipt for a finished seed. A sibling of the home, so it sits outside the mount the agent sees. */
export const workspaceHomeSeededMarker = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  `${workspaceHomeDir(workspaceId, root)}.seeded`;

// System packages this workspace installed, replayed into a rebuilt container. A sibling of the
// home for the same reason as the marker: durable, but not writable by the agent it describes.
export const workspaceAptRecipeFile = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  `${workspaceHomeDir(workspaceId, root)}.apt.json`;

// The installed versions of those packages as .deb files, so a rebuilt container reinstalls them
// offline. Never mounted: the agent shares the app's uid, so it must not see where root installs from.
export const workspaceAptDebsDir = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  `${workspaceHomeDir(workspaceId, root)}.apt-debs`;

/** A workspace's work-tree directory, keyed by its immutable id. */
export const workspaceDir = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  path.join(root, workspaceId);

/** The workspace's versioning git-dir, held outside the work-tree so the agent never sees it. */
export const workspaceVersioningDir = (workspaceId: string, root: string = WORKSPACES_ROOT): string =>
  path.join(root, ".versioning", workspaceId);

/** Every on-disk artifact a workspace owns — the footprint restore rebuilds and a prune removes. */
export const workspaceArtifactPaths = (workspaceId: string, root: string = WORKSPACES_ROOT): string[] => [
  workspaceDir(workspaceId, root),
  workspaceHomeDir(workspaceId, root),
  workspaceVersioningDir(workspaceId, root),
  workspaceAptRecipeFile(workspaceId, root),
  workspaceAptDebsDir(workspaceId, root),
  workspaceHomeSeededMarker(workspaceId, root),
];
