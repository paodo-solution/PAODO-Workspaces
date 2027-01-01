// MCP servers: a registry of names, and one folder of files per server in data/.mcp-servers/<id>/. Read fresh
// from disk so every module instance agrees.
import fs from "fs";
import path from "path";
import { removeTree } from "../infra/archive/core";
import { atomicSaveJson, readJsonList } from "../infra/jsonPersist";
import { createAuditLogger } from "../infra/logger";
import { mcpServersContentDir, mcpServersRegistryFile } from "../infra/paths";
import { isDomainAllowlist } from "../workspace/domain";
import type { DomainAllowlist } from "../workspace/types";
import { disconnectMcpServer, listMcpServerConnections } from "./connections";
import { writeInitialFiles } from "./files";
import { McpServerNameError, normalizeForUniqueness, validateMcpServerName } from "./name";

const audit = createAuditLogger("mcpServerStore");

export interface McpServer {
  id: string;
  name: string;
  createdAt: string;
  /** Off when absent, as for a server created or restored from before the setting existed. */
  internetAccess?: boolean;
  domainAllowlist?: DomainAllowlist;
}

export interface McpServerAccess {
  internetAccess: boolean;
  domainAllowlist: DomainAllowlist;
}

const REGISTRY_FILE = mcpServersRegistryFile();
const CONTENT_DIR = mcpServersContentDir();

/** Absolute host path holding a server's files. Keyed by UUID, so it is rename-safe. */
export function mcpServerDir(id: string): string {
  return path.join(CONTENT_DIR, id);
}

export function listMcpServers(): McpServer[] {
  return readJsonList<McpServer>(REGISTRY_FILE);
}

/** The MCP servers the graph links to a workspace, in the registry's order. */
export function getMcpServersForWorkspace(workspaceId: string): McpServer[] {
  const linked = new Set(
    listMcpServerConnections()
      .filter((connection) => connection.workspaceId === workspaceId)
      .map((connection) => connection.mcpServerId),
  );
  return linked.size ? listMcpServers().filter((server) => linked.has(server.id)) : [];
}

export function getMcpServer(id: string): McpServer | undefined {
  return listMcpServers().find((server) => server.id === id);
}

/** A server's internet settings. A malformed allowlist turns access off rather than opening it. */
export function accessOf({ internetAccess, domainAllowlist }: McpServer): McpServerAccess {
  if (domainAllowlist === undefined || isDomainAllowlist(domainAllowlist)) {
    return {
      internetAccess: internetAccess === true,
      domainAllowlist: domainAllowlist ?? { restricted: false, domains: [] },
    };
  }
  return { internetAccess: false, domainAllowlist: { restricted: true, domains: [] } };
}

/** The registry only: lib/operations/mcpServers/access.ts keeps the proxy's policy in step. */
export function saveMcpServerAccess(id: string, access: McpServerAccess): void {
  const servers = listMcpServers();
  atomicSaveJson(
    REGISTRY_FILE,
    servers.map((server) => (server.id === id ? { ...server, ...access } : server)),
  );
}

function assertNameAvailable(name: string, servers: McpServer[], exceptId?: string): void {
  const key = normalizeForUniqueness(name);
  if (servers.some((server) => server.id !== exceptId && normalizeForUniqueness(server.name) === key)) {
    throw new McpServerNameError("MCP_SERVER_NAME_CONFLICT", `An MCP server named "${name}" already exists.`);
  }
}

export function createMcpServer(rawName: string): McpServer {
  const servers = listMcpServers();
  const name = validateMcpServerName(rawName);
  assertNameAvailable(name, servers);
  const server: McpServer = { id: crypto.randomUUID(), name, createdAt: new Date().toISOString() };
  const dir = mcpServerDir(server.id);
  try {
    writeInitialFiles(dir);
    atomicSaveJson(REGISTRY_FILE, [...servers, server]);
  } catch (err) {
    // Nothing would point at a folder left behind.
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  audit.info({ event: "mcp_server_created", mcpServerId: server.id, name }, "MCP server created");
  return server;
}

export function renameMcpServer(id: string, rawName: string): McpServer | undefined {
  const servers = listMcpServers();
  const server = servers.find((candidate) => candidate.id === id);
  if (!server) return undefined;
  const name = validateMcpServerName(rawName);
  assertNameAvailable(name, servers, id);
  server.name = name;
  atomicSaveJson(REGISTRY_FILE, servers);
  return server;
}

// Files first: that is the step that can fail. The registry entry goes last, as what lets the user retry.
export async function deleteMcpServer(id: string): Promise<boolean> {
  if (!getMcpServer(id)) return false;
  await removeTree(mcpServerDir(id));
  disconnectMcpServer(id);
  // Re-read: a server may have been created while the files were being removed.
  atomicSaveJson(
    REGISTRY_FILE,
    listMcpServers().filter((server) => server.id !== id),
  );
  audit.info({ event: "mcp_server_deleted", mcpServerId: id }, "MCP server deleted");
  return true;
}
