// Captures the MCP server registry, its workspace links and every server's files as one verifiable archive.
// The files are taken whole, whatever they are, so nothing secret may ever be stored among them.
import { mkdtemp, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import {
  archiveSource,
  archiveStamp,
  describeMembers,
  resolveDestination,
  slugify,
  stageContentTree,
  stageJsonList,
  writeArchive,
} from "../archive/core";
import { createAuditLogger } from "../logger";
import { mcpServerConnectionsFile, mcpServersContentDir, mcpServersRegistryFile } from "../paths";
import { SCHEMA_VERSIONS, MANIFEST_MEMBER } from "../../archive/manifest";
import {
  CONNECTIONS_MEMBER,
  CONTENT_MEMBER,
  MCP_SERVERS_MEMBER_ORDER,
  REGISTRY_MEMBER,
  type McpServersArchiveManifest,
} from "../../mcpServers/archive";

const audit = createAuditLogger("archive");

const ARCHIVE_SUFFIX = ".tar.gz";

export interface McpServersArchiveResult {
  path: string;
  bytes: number;
  manifest: McpServersArchiveManifest;
}

export interface McpServersArchiveOptions {
  /** Root holding the registry, the links and the servers' files. Overridable for tests. */
  rootDir?: string;
}

/** Writes a gzipped archive of the MCP server registry, links and files. */
export async function archiveMcpServers(
  dest: string,
  opts: McpServersArchiveOptions = {},
): Promise<McpServersArchiveResult> {
  const root = opts.rootDir;
  const capturedAt = new Date();
  const source = archiveSource(capturedAt);
  let stageDir: string | undefined;

  try {
    const target = await resolveDestination(
      dest,
      ARCHIVE_SUFFIX,
      () => `paodo-mcp-servers-${slugify(source.deployment)}-${archiveStamp(capturedAt)}${ARCHIVE_SUFFIX}`,
    );
    stageDir = await mkdtemp(path.join(os.tmpdir(), "paodo-mcp-servers-archive-"));

    await stageJsonList(mcpServersRegistryFile(root), path.join(stageDir, REGISTRY_MEMBER));
    await stageJsonList(mcpServerConnectionsFile(root), path.join(stageDir, CONNECTIONS_MEMBER));
    await stageContentTree(mcpServersContentDir(root), path.join(stageDir, CONTENT_MEMBER), stageDir);

    const manifest: McpServersArchiveManifest = {
      schemaVersion: SCHEMA_VERSIONS["mcp-servers"],
      kind: "mcp-servers",
      source,
      contents: await describeMembers(stageDir, [REGISTRY_MEMBER, CONNECTIONS_MEMBER, CONTENT_MEMBER]),
    };
    await writeFile(path.join(stageDir, MANIFEST_MEMBER), JSON.stringify(manifest, null, 2));

    const members = [...MCP_SERVERS_MEMBER_ORDER];
    const bytes = await writeArchive(stageDir, members, target, { gzip: true });

    audit.info(
      { event: "mcp_servers_archived", deployment: source.deployment, path: target, bytes, members },
      "MCP servers archived",
    );
    return { path: target, bytes, manifest };
  } catch (err) {
    audit.error(
      { event: "mcp_servers_archive_failed", outcome: "mcp_servers_not_archived", err, deployment: source.deployment },
      "MCP servers archive failed",
    );
    throw err;
  } finally {
    if (stageDir) await rm(stageDir, { recursive: true, force: true });
  }
}
