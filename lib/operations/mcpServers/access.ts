// An MCP server's internet access, allowed domains and secrets: the workspaces' rules, on the server's own proxy
// principal. The workspace that calls a tool lends it nothing.
import { createAuditLogger, createLogger } from "@/lib/infra/logger";
import {
  deleteInternetAccessPolicy,
  setInternetAccessPolicy,
  type InternetAccessRecord,
} from "@/lib/infra/proxy/internetAccessPolicy";
import { mcpPrincipal } from "@/lib/infra/proxy/mcpPrincipal";
import { deleteAllForWorkspace, deleteSecret } from "@/lib/infra/security/workspaceSecretStore";
import { AppError } from "@/lib/errors/appError";
import {
  accessOf,
  getMcpServer,
  listMcpServers,
  saveMcpServerAccess,
  type McpServerAccess,
} from "@/lib/mcpServers/store";
import {
  validateAllowedDomains,
  validateDomainRestriction,
  validateInternetAccess,
} from "@/lib/operations/egressSettings";
import { listSecrets, storeSecret, validateSecret, type ThirdPartySecret } from "@/lib/operations/secrets";

const log = createLogger("mcpServerAccess");
const audit = createAuditLogger("mcpServerAccess");

/** The wire names of a workspace's internet-access route, so both pages share one client. */
export interface AccessView {
  enabled: boolean;
  domainRestriction: boolean;
  allowedDomains: string[];
}

export interface AccessReceipt {
  ok: true;
  mcpServerId: string;
  applied: { internetAccess: boolean; domainRestriction: boolean; allowedDomains: string[] };
}

function requireAccess(id: string): McpServerAccess {
  const server = getMcpServer(id);
  if (!server) throw new AppError("NOT_FOUND", `MCP server ${id} not found`, { field: "mcpServerId" });
  return accessOf(server);
}

export function readMcpServerAccess(id: string): AccessView {
  const { internetAccess, domainAllowlist } = requireAccess(id);
  return {
    enabled: internetAccess,
    domainRestriction: domainAllowlist.restricted,
    allowedDomains: domainAllowlist.domains,
  };
}

// Registry, then the proxy's policy, rolled back together. The policy alone cuts off cages already running.
export function updateMcpServerAccess(id: string, input: Record<string, unknown>): AccessReceipt {
  const previous = requireAccess(id);
  const { enabled, domainRestriction, allowedDomains } = input;
  if (enabled === undefined && domainRestriction === undefined && allowedDomains === undefined) {
    throw new AppError("INVALID_REQUEST", "send at least one of: enabled, domainRestriction, allowedDomains");
  }
  const { restricted, domains } = previous.domainAllowlist;
  const next: McpServerAccess = {
    internetAccess: enabled === undefined ? previous.internetAccess : validateInternetAccess(enabled),
    domainAllowlist: {
      restricted: domainRestriction === undefined ? restricted : validateDomainRestriction(domainRestriction),
      domains: allowedDomains === undefined ? domains : validateAllowedDomains(allowedDomains),
    },
  };
  saveMcpServerAccess(id, next);
  try {
    setInternetAccessPolicy(mcpPrincipal(id), next.internetAccess, next.domainAllowlist);
  } catch (err) {
    saveMcpServerAccess(id, previous);
    throw err;
  }
  audit.info({ event: "mcp_server_access_changed", mcpServerId: id, ...next }, "MCP server internet access changed");
  return {
    ok: true,
    mcpServerId: id,
    applied: {
      internetAccess: next.internetAccess,
      domainRestriction: next.domainAllowlist.restricted,
      allowedDomains: next.domainAllowlist.domains,
    },
  };
}

export function listMcpServerSecrets(id: string): ThirdPartySecret[] {
  return listSecrets(mcpPrincipal(id), requireAccess(id));
}

export function storeMcpServerSecret(id: string, input: unknown): ThirdPartySecret {
  requireAccess(id);
  return storeSecret(mcpPrincipal(id), validateSecret(input), () => requireAccess(id));
}

export function deleteMcpServerSecret(id: string, name: string): boolean {
  requireAccess(id);
  return deleteSecret(mcpPrincipal(id), name);
}

export function forgetMcpServerAccess(id: string): void {
  deleteAllForWorkspace(mcpPrincipal(id));
  deleteInternetAccessPolicy(mcpPrincipal(id));
}

// For the boot-time rebuild of the proxy's policy. An unreadable registry yields nothing, which blocks every server.
export function mcpServerAccessRecords(): InternetAccessRecord[] {
  try {
    return listMcpServers().map((server) => ({ id: mcpPrincipal(server.id), ...accessOf(server) }));
  } catch (err) {
    log.error(
      { event: "mcp_server_registry_unreadable", outcome: "mcp_servers_offline", err },
      "MCP server registry could not be read — every MCP server is offline",
    );
    return [];
  }
}
