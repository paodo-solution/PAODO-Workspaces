// MCP server use cases, the same for the UI and the CLI. Name rules live in lib/mcpServers/name.ts, the files'
// format in lib/mcpServers/files.ts.
import { AppError, ifDefined, requireNonEmptyString, requireString } from "@/lib/errors/appError";
import { prepareInstructions, readInstructions, readTools, type ToolSummary } from "@/lib/mcpServers/files";
import { MAX_INSTRUCTIONS_LENGTH } from "@/lib/mcpServers/layout";
import type { McpServerNetworks } from "@/lib/infra/docker/mcpServerNetworks";
import { mcpServerConnectionCounts, type McpServerConnectionCounts } from "@/lib/operations/connections/counts";
import {
  validateAllowedDomains,
  validateDomainRestriction,
  validateInternetAccess,
} from "@/lib/operations/egressSettings";
import type { ThirdPartySecret } from "@/lib/operations/secrets";
import { forgetMcpServerAccess, listMcpServerSecrets, readMcpServerAccess, updateMcpServerAccess } from "./access";
import * as store from "@/lib/mcpServers/store";
import type { McpServer } from "@/lib/mcpServers/store";

export type McpServerSummary = Pick<McpServer, "id" | "name" | "createdAt">;

export interface McpServerDetails extends McpServerSummary {
  /** Null when mcp-server.json is missing or broken: the server still opens, so its files can be looked at. */
  instructions: string | null;
  /** Null when tools.json is missing or broken. */
  tools: ToolSummary[] | null;
  internetAccess: boolean;
  domainRestriction: boolean;
  allowedDomains: string[];
  /** What run.ts can read from process.env, never a value: those are entered in the UI only. */
  secrets: Omit<ThirdPartySecret, "createdAt">[];
  connections: McpServerConnectionCounts;
}

/** `applied` holds the stored values, since names are trimmed and NFC-folded. */
export interface McpServerUpdateReceipt {
  ok: true;
  mcpServerId: string;
  applied: {
    name?: string;
    instructions?: string;
    internetAccess?: boolean;
    domainRestriction?: boolean;
    allowedDomains?: string[];
  };
}

export const UPDATABLE_FIELDS = [
  "name",
  "instructions",
  "internetAccess",
  "domainRestriction",
  "allowedDomains",
] as const;

const summaryOf = ({ id, name, createdAt }: McpServer): McpServerSummary => ({ id, name, createdAt });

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

export function listMcpServers(): McpServerSummary[] {
  return store.listMcpServers().map(summaryOf);
}

export async function readMcpServer(id: string): Promise<McpServerDetails> {
  const server = requireServer(id);
  const dir = store.mcpServerDir(id);
  const [instructions, tools] = await Promise.all([readInstructions(dir), readTools(dir)]);
  const { enabled, domainRestriction, allowedDomains } = readMcpServerAccess(id);
  return {
    ...summaryOf(server),
    instructions,
    tools,
    internetAccess: enabled,
    domainRestriction,
    allowedDomains,
    secrets: listMcpServerSecrets(id).map(({ createdAt: _createdAt, ...secret }) => secret),
    connections: mcpServerConnectionCounts(id),
  };
}

export function createMcpServer(input: Record<string, unknown>): McpServer {
  return store.createMcpServer(requireNonEmptyString(input.name, "name"));
}

function checkFieldNames(input: Record<string, unknown>): void {
  const fields = UPDATABLE_FIELDS as readonly string[];
  const unknown = Object.keys(input).filter((key) => !fields.includes(key));
  const acceptedFields = [...UPDATABLE_FIELDS];
  if (unknown.length > 0) {
    throw new AppError("INVALID_REQUEST", `unknown field(s): ${unknown.join(", ")} — accepted: ${fields.join(", ")}`, {
      fields: unknown,
      acceptedFields,
    });
  }
  if (fields.every((field) => input[field] === undefined)) {
    throw new AppError("INVALID_REQUEST", `no fields supplied — send at least one of: ${fields.join(", ")}`, {
      acceptedFields,
    });
  }
}

// Everything is checked before anything is saved, and the name goes first, as one already taken is the last possible
// refusal: a refused request changes nothing.
export async function updateMcpServer(id: string, input: Record<string, unknown>): Promise<McpServerUpdateReceipt> {
  requireServer(id);
  checkFieldNames(input);
  const name = ifDefined(input.name, (value) => requireNonEmptyString(value, "name"));
  const instructions = ifDefined(input.instructions, requireInstructions);
  const access = {
    internetAccess: ifDefined(input.internetAccess, validateInternetAccess),
    domainRestriction: ifDefined(input.domainRestriction, validateDomainRestriction),
    allowedDomains: ifDefined(input.allowedDomains, validateAllowedDomains),
  };
  const dir = store.mcpServerDir(id);
  // The same rule as saving the files (lib/mcpServers/requirements.ts): tools need instructions.
  if (instructions === "" && (await readTools(dir))?.length) {
    throw new AppError("INVALID_REQUEST", "An MCP server with tools needs instructions.", { field: "instructions" });
  }
  const saveInstructions = instructions === undefined ? undefined : await prepareInstructions(dir, instructions);

  const renamed = name === undefined ? undefined : store.renameMcpServer(id, name);
  await saveInstructions?.();
  if (Object.values(access).some((value) => value !== undefined)) {
    const { internetAccess: enabled, ...domains } = access;
    updateMcpServerAccess(id, { enabled, ...domains });
  }
  const values = { name: renamed?.name, instructions, ...access };
  const applied = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
  return { ok: true, mcpServerId: id, applied };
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
