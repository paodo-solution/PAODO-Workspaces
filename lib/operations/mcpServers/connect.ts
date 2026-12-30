// MCP server↔workspace links. Both ends must exist: the store keeps ids only and cannot check them.
import { connectionKind } from "@/lib/connections/ids";
import { AppError, requireNonEmptyString, requireString } from "@/lib/errors/appError";
import { getStore } from "@/lib/infra/services";
import { connectMcpServer, removeMcpServerConnection, type McpServerConnection } from "@/lib/mcpServers/connections";
import { getMcpServer } from "@/lib/mcpServers/store";

/** Absent and null both mean "no handle recorded". */
const optionalHandle = (value: unknown, field: string): string | undefined =>
  value === undefined || value === null ? undefined : requireString(value, field);

export function connectMcpServerToWorkspace(input: Record<string, unknown>): McpServerConnection {
  const mcpServerId = requireNonEmptyString(input.mcpServerId, "mcpServerId");
  const workspaceId = requireNonEmptyString(input.workspaceId, "workspaceId");
  const sourceHandle = optionalHandle(input.sourceHandle, "sourceHandle");
  const targetHandle = optionalHandle(input.targetHandle, "targetHandle");
  if (!getMcpServer(mcpServerId)) {
    throw new AppError("NOT_FOUND", `MCP server ${mcpServerId} not found`, { field: "mcpServerId" });
  }
  if (!getStore().getWorkspace(workspaceId)) {
    throw new AppError("NOT_FOUND", `workspace ${workspaceId} not found`, { field: "workspaceId" });
  }
  return connectMcpServer({ mcpServerId, workspaceId, sourceHandle, targetHandle });
}

// `deleted: false` when the link is already gone, not an error: the graph may save after its server was deleted.
export function disconnectMcpServerFromWorkspace(input: Record<string, unknown>): { deleted: boolean } {
  const connectionId = requireNonEmptyString(input.connectionId, "connectionId");
  if (connectionKind(connectionId) !== "mcp") {
    throw new AppError("INVALID_REQUEST", "connectionId must be an MCP server link id, which starts with mcp_", {
      field: "connectionId",
    });
  }
  return { deleted: removeMcpServerConnection(connectionId) };
}
