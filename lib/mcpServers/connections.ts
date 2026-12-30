// Which workspaces each MCP server is linked to: the agents allowed to use its tools. Read fresh from disk, like
// the server registry.
import { mintConnectionId } from "../connections/ids";
import { atomicSaveJson, readJsonList } from "../infra/jsonPersist";
import { mcpServerConnectionsFile } from "../infra/paths";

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

/** One link per pair: connecting a pair again keeps its id and moves its handles. */
export function connectMcpServer(link: Omit<McpServerConnection, "id">): McpServerConnection {
  const connections = listMcpServerConnections();
  const index = connections.findIndex(
    ({ mcpServerId, workspaceId }) => mcpServerId === link.mcpServerId && workspaceId === link.workspaceId,
  );
  const connection = { ...link, id: connections[index]?.id ?? mintConnectionId("mcp") };
  atomicSaveJson(CONNECTIONS_FILE, index === -1 ? [...connections, connection] : connections.with(index, connection));
  return connection;
}

/** Removes the links `matches` picks. False when there were none. */
function removeWhere(matches: (connection: McpServerConnection) => boolean): boolean {
  const connections = listMcpServerConnections();
  const kept = connections.filter((connection) => !matches(connection));
  if (kept.length === connections.length) return false;
  atomicSaveJson(CONNECTIONS_FILE, kept);
  return true;
}

export const removeMcpServerConnection = (id: string): boolean => removeWhere((connection) => connection.id === id);

/** Remove every link of a deleted MCP server. */
export const disconnectMcpServer = (mcpServerId: string): boolean =>
  removeWhere((connection) => connection.mcpServerId === mcpServerId);

/** Remove every link of a deleted workspace. */
export const disconnectWorkspace = (workspaceId: string): void => {
  removeWhere((connection) => connection.workspaceId === workspaceId);
};
