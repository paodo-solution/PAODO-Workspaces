// Which MCP tools a workspace gets: mcp_terminal alone, once the graph links an MCP server to it.
import { getMcpServersForWorkspace } from "@/lib/mcpServers/store";
import type { McpScriptDeps } from "@/lib/operations/mcpServers/runScript";
import { McpTerminalTool } from "./tools/mcpTerminal";

export function mcpToolset(workspaceId: string, sandboxes: McpScriptDeps): McpTerminalTool[] {
  return getMcpServersForWorkspace(workspaceId).length ? [new McpTerminalTool(workspaceId, sandboxes)] : [];
}
