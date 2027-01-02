import { MANIFEST_MEMBER, type ArchiveManifest } from "../archive/manifest";

export const REGISTRY_MEMBER = "mcp-servers.json";
export const CONNECTIONS_MEMBER = "mcp-server-connections.json";
export const CONTENT_MEMBER = "mcp-servers-content.tar.gz";

// Manifest first, so `tar xOf archive.tar.gz manifest.json` says what an archive is without unpacking it.
export const MCP_SERVERS_MEMBER_ORDER = [MANIFEST_MEMBER, REGISTRY_MEMBER, CONNECTIONS_MEMBER, CONTENT_MEMBER] as const;

export interface McpServersArchiveManifest extends ArchiveManifest {
  kind: "mcp-servers";
}
