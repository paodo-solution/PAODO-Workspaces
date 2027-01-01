// How an MCP server is named beside the workspaces' plain ids in the proxy's policy, secrets and signatures.
// Imports nothing, so the signing code can share it.
const PREFIX = "mcp_";

/** The key of an MCP server's internet policy and secrets. */
export const mcpPrincipal = (serverId: string): string => `${PREFIX}${serverId}`;
export const isMcpPrincipal = (principal: string): boolean => principal.startsWith(PREFIX);
