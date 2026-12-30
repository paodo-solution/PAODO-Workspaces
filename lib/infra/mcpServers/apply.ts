// Restores MCP servers from their archive: the inverse of archiveMcpServers. The archive always carries both
// members (empty when unset), so live state is replaced wholesale to match.
import { copyFile, mkdir } from "fs/promises";
import path from "path";
import { withExtractedArchive, extractArchive, exists, removeTree } from "../archive/core";
import { createAuditLogger } from "../logger";
import { WORKSPACES_ROOT, mcpServersContentDir, mcpServersRegistryFile } from "../paths";
import { CONTENT_MEMBER, REGISTRY_MEMBER } from "../../mcpServers/archive";

const audit = createAuditLogger("restore");

export interface McpServersApplyOptions {
  /** Root the registry and files live under. Defaults to WORKSPACES_ROOT. */
  rootDir?: string;
  /** Overwrite existing MCP servers rather than refuse. */
  force?: boolean;
}

export async function applyMcpServersArchive(archivePath: string, opts: McpServersApplyOptions = {}): Promise<void> {
  const root = opts.rootDir ?? WORKSPACES_ROOT;
  await withExtractedArchive(archivePath, async (stageDir) => {
    const registry = mcpServersRegistryFile(root);
    const contentDir = mcpServersContentDir(root);

    if (!opts.force && ((await exists(registry)) || (await exists(contentDir)))) {
      throw new Error(`refusing to overwrite existing MCP servers under ${root} without force`);
    }

    // Files, then registry last: the safe order deleteMcpServer uses.
    await removeTree(contentDir);
    await mkdir(contentDir, { recursive: true });
    await extractArchive(path.join(stageDir, CONTENT_MEMBER), contentDir);
    await copyFile(path.join(stageDir, REGISTRY_MEMBER), registry);

    audit.info({ event: "mcp_servers_restored", path: registry }, "MCP servers restored");
  });
}
