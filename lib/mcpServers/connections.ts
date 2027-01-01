// Which workspaces each MCP server is linked to: the agents allowed to use its tools. Read fresh from disk, like
// the server registry.
import { mintConnectionId } from "../connections/ids";
import { atomicSaveJson, readJsonList } from "../infra/jsonPersist";
import { createAuditLogger, createLogger } from "../infra/logger";
import { mcpServerConnectionsFile } from "../infra/paths";

const log = createLogger("mcpServerConnections");
const audit = createAuditLogger("mcpServerConnections");

export interface McpServerConnection {
  id: string;
  mcpServerId: string;
  workspaceId: string;
  /** Where the link attaches in the graph editor. */
  sourceHandle?: string;
  targetHandle?: string;
}

const CONNECTIONS_FILE = mcpServerConnectionsFile();

export function listMcpServerConnections(): McpServerConnection[] {
  return readJsonList<McpServerConnection>(CONNECTIONS_FILE);
}

/** One link per pair: connecting a pair again keeps its id, and its handles unless new ones are given. */
export function connectMcpServer(link: Omit<McpServerConnection, "id">): McpServerConnection {
  const connections = listMcpServerConnections();
  const index = connections.findIndex(
    ({ mcpServerId, workspaceId }) => mcpServerId === link.mcpServerId && workspaceId === link.workspaceId,
  );
  const existing = connections[index];
  const connection = {
    ...link,
    id: existing?.id ?? mintConnectionId("mcp"),
    sourceHandle: link.sourceHandle ?? existing?.sourceHandle,
    targetHandle: link.targetHandle ?? existing?.targetHandle,
  };
  atomicSaveJson(CONNECTIONS_FILE, index === -1 ? [...connections, connection] : connections.with(index, connection));
  // Moving a link in the graph gives no new access.
  if (index === -1) {
    const { mcpServerId, workspaceId } = connection;
    audit.info({ event: "mcp_server_connected", mcpServerId, workspaceId }, "MCP server connected");
  }
  return connection;
}

/** Removes the links `matches` picks. False when there were none. */
function removeWhere(matches: (connection: McpServerConnection) => boolean): boolean {
  const connections = listMcpServerConnections();
  const kept = connections.filter((connection) => !matches(connection));
  if (kept.length === connections.length) return false;
  atomicSaveJson(CONNECTIONS_FILE, kept);
  for (const { mcpServerId, workspaceId } of connections.filter(matches)) {
    audit.info({ event: "mcp_server_disconnected", mcpServerId, workspaceId }, "MCP server disconnected");
  }
  return true;
}

export const removeMcpServerConnection = (id: string): boolean => removeWhere((connection) => connection.id === id);

// Called mid-deletion: throwing on an unreadable file would block deleting every workspace and server. A link
// left behind points at an id that is never reused, so it gives nobody access.
function forgetLinks(matches: (connection: McpServerConnection) => boolean, context: Record<string, string>): void {
  try {
    removeWhere(matches);
  } catch (err) {
    log.error(
      {
        event: "mcp_server_links_cleanup_failed",
        outcome: "stale_links_may_remain",
        err,
        filePath: CONNECTIONS_FILE,
        ...context,
      },
      "failed to remove MCP server links",
    );
  }
}

/** Remove every link of a deleted MCP server. */
export const disconnectMcpServer = (mcpServerId: string): void =>
  forgetLinks((connection) => connection.mcpServerId === mcpServerId, { mcpServerId });

/** Remove every link of a deleted workspace. */
export const disconnectWorkspace = (workspaceId: string): void =>
  forgetLinks((connection) => connection.workspaceId === workspaceId, { workspaceId });
