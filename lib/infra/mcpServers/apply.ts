// Restores MCP servers from their archive: the inverse of archiveMcpServers. The archive always carries every
// member (empty when unset), so live state is replaced wholesale to match.
import { copyFile, mkdir } from "fs/promises";
import path from "path";
import { withExtractedArchive, extractArchive, exists, removeTree } from "../archive/core";
import { createAuditLogger } from "../logger";
import { WORKSPACES_ROOT, mcpServerConnectionsFile, mcpServersContentDir, mcpServersRegistryFile } from "../paths";
import { CONNECTIONS_MEMBER, CONTENT_MEMBER, REGISTRY_MEMBER } from "../../mcpServers/archive";

const audit = createAuditLogger("restore");

export interface McpServersApplyOptions {
  /** Root the registry, links and files live under. Defaults to WORKSPACES_ROOT. */
  rootDir?: string;
  /** Overwrite existing MCP servers rather than refuse. */
  force?: boolean;
}

export async function applyMcpServersArchive(archivePath: string, opts: McpServersApplyOptions = {}): Promise<void> {
  const root = opts.rootDir ?? WORKSPACES_ROOT;
  await withExtractedArchive(archivePath, async (stageDir) => {
    const registry = mcpServersRegistryFile(root);
    const connections = mcpServerConnectionsFile(root);
    const contentDir = mcpServersContentDir(root);

    if (!opts.force && ((await exists(registry)) || (await exists(connections)) || (await exists(contentDir)))) {
      throw new Error(`refusing to overwrite existing MCP servers under ${root} without force`);
    }

    // Files, then links, then registry last: the safe order deleteMcpServer uses.
    await removeTree(contentDir);
    await mkdir(contentDir, { recursive: true });
    await extractArchive(path.join(stageDir, CONTENT_MEMBER), contentDir);
    await copyFile(path.join(stageDir, CONNECTIONS_MEMBER), connections);
    await copyFile(path.join(stageDir, REGISTRY_MEMBER), registry);

    audit.info({ event: "mcp_servers_restored", path: registry }, "MCP servers restored");
  });
}
