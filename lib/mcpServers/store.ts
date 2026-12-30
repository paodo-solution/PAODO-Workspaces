// MCP servers: a registry of names, and one folder of files per server in data/.mcp-servers/<id>/. Read fresh
// from disk so every module instance agrees.
import fs from "fs";
import path from "path";
import { removeTree } from "../infra/archive/core";
import { atomicSaveJson } from "../infra/jsonPersist";
import { createLogger } from "../infra/logger";
import { mcpServersContentDir, mcpServersRegistryFile } from "../infra/paths";
import { writeInitialFiles } from "./files";
import { McpServerNameError, normalizeForUniqueness, validateMcpServerName } from "./name";

const log = createLogger("mcpServerStore");

export interface McpServer {
  id: string;
  name: string;
  createdAt: string;
}

const REGISTRY_FILE = mcpServersRegistryFile();
const CONTENT_DIR = mcpServersContentDir();

/** Absolute host path holding a server's files. Keyed by UUID, so it is rename-safe. */
export function mcpServerDir(id: string): string {
  return path.join(CONTENT_DIR, id);
}

// Only a missing registry means "no servers". An unreadable one throws: read as empty, the next create would
// overwrite it and lose every server.
export function listMcpServers(): McpServer[] {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8")) as McpServer[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function getMcpServer(id: string): McpServer | undefined {
  return listMcpServers().find((server) => server.id === id);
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
  log.info({ id: server.id, name }, "created MCP server");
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

// Files first: that is the step that can fail, and the registry entry is what lets the user retry.
export async function deleteMcpServer(id: string): Promise<boolean> {
  if (!getMcpServer(id)) return false;
  await removeTree(mcpServerDir(id));
  // Re-read: a server may have been created while the files were being removed.
  atomicSaveJson(
    REGISTRY_FILE,
    listMcpServers().filter((server) => server.id !== id),
  );
  log.info({ id }, "deleted MCP server");
  return true;
}
