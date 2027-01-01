// MCP server use cases, free of HTTP so the CLI routes to come can share them. Name rules live in
// lib/mcpServers/name.ts, the files' format in lib/mcpServers/files.ts.
import { AppError, requireNonEmptyString, requireString } from "@/lib/errors/appError";
import { readInstructions, readTools, writeInstructions, type ToolSummary } from "@/lib/mcpServers/files";
import { MAX_INSTRUCTIONS_LENGTH } from "@/lib/mcpServers/layout";
import type { McpServerNetworks } from "@/lib/infra/docker/mcpServerNetworks";
import { forgetMcpServerAccess } from "./access";
import * as store from "@/lib/mcpServers/store";
import type { McpServer } from "@/lib/mcpServers/store";

export interface McpServerDetails extends McpServer {
  /** Null when mcp-server.json is missing or broken: the server still opens, so its files can be looked at. */
  instructions: string | null;
  /** Null when tools.json is missing or broken. */
  tools: ToolSummary[] | null;
}

/** `applied` holds the stored values, since names are trimmed and NFC-folded. */
export interface McpServerUpdateReceipt {
  ok: true;
  mcpServerId: string;
  applied: { name?: string; instructions?: string };
}

export const UPDATABLE_FIELDS = ["name", "instructions"] as const;

function requireServer(id: string): McpServer {
  const server = store.getMcpServer(id);
  if (!server) throw new AppError("NOT_FOUND", `MCP server ${id} not found`, { field: "mcpServerId" });
  return server;
}

function requireInstructions(value: unknown): string {
  const instructions = requireString(value, "instructions").trim();
  if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
    throw new AppError("INVALID_REQUEST", `instructions cannot exceed ${MAX_INSTRUCTIONS_LENGTH} characters`, {
      field: "instructions",
    });
  }
  return instructions;
}

export function listMcpServers(): McpServer[] {
  return store.listMcpServers();
}

export async function readMcpServer(id: string): Promise<McpServerDetails> {
  const server = requireServer(id);
  const dir = store.mcpServerDir(id);
  const [instructions, tools] = await Promise.all([readInstructions(dir), readTools(dir)]);
  return { ...server, instructions, tools };
}

export function createMcpServer(input: Record<string, unknown>): McpServer {
  return store.createMcpServer(requireNonEmptyString(input.name, "name"));
}

// One field per request: they live in two files, so a second refusal could leave the first half applied.
export async function updateMcpServer(id: string, input: Record<string, unknown>): Promise<McpServerUpdateReceipt> {
  requireServer(id);
  const [field, ...others] = Object.keys(input);
  if (others.length === 0 && field === "name") {
    const renamed = store.renameMcpServer(id, requireNonEmptyString(input.name, "name"));
    return { ok: true, mcpServerId: id, applied: { name: renamed?.name } };
  }
  if (others.length === 0 && field === "instructions") {
    const instructions = requireInstructions(input.instructions);
    const dir = store.mcpServerDir(id);
    // The same rule as saving the files (lib/mcpServers/requirements.ts): tools need instructions.
    if (!instructions && (await readTools(dir))?.length) {
      throw new AppError("INVALID_REQUEST", "An MCP server with tools needs instructions.", { field: "instructions" });
    }
    await writeInstructions(dir, instructions);
    return { ok: true, mcpServerId: id, applied: { instructions } };
  }
  throw new AppError("INVALID_REQUEST", `send exactly one of: ${UPDATABLE_FIELDS.join(", ")}`, {
    acceptedFields: [...UPDATABLE_FIELDS],
  });
}

export async function deleteMcpServer(
  id: string,
  networks: Pick<McpServerNetworks, "remove">,
): Promise<{ deleted: true }> {
  requireServer(id);
  // Secrets and policy first: if the deletion then fails, the server is left with less access, never more.
  forgetMcpServerAccess(id);
  await store.deleteMcpServer(id);
  await networks.remove(id);
  return { deleted: true };
}
