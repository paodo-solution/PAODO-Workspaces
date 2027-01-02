// Gathers every per-workspace block of the system prompt, so no prompt path can miss one.

import fs from "fs";
import path from "path";
import { MAX_AGENTS_MD_BYTES } from "../infra/limits";
import { createLogger } from "../infra/logger";
import { getDrivesForWorkspace, formatDriveLine } from "@/lib/drives/store";
import { formatServerForPrompt } from "@/lib/mcpServers/files";
import { getMcpServersForWorkspace, mcpServerDir } from "@/lib/mcpServers/store";
import { listSecretMeta } from "../infra/security/workspaceSecretStore";
import { getContainers, getStore } from "../infra/services";
import { AGENTS_MD_TEMPLATE } from "../infra/workspace/scaffold";
import { blockedHosts, enforcedDomains } from "../workspace/domain";

const log = createLogger("promptContext");

export interface WorkspacePromptInputs {
  agentsContent?: string;
  networkInfo?: string;
  drivesInfo?: string;
  mcpServersInfo?: string;
  secretsInfo?: string;
  backgroundTasksInfo?: string;
}

// The agent controls this path, so read it only as a regular file: never follow a link, never block on a FIFO.
const AGENTS_MD_OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

const REFUSALS = {
  not_regular_file: "AGENTS.md is not a regular file — workspace instructions omitted",
  too_large: `AGENTS.md is ${MAX_AGENTS_MD_BYTES} bytes or more — workspace instructions omitted`,
};

function refuseAgentsMd(workspaceDir: string, reason: keyof typeof REFUSALS): undefined {
  log.warn({ event: `agents_md_${reason}`, outcome: "workspace_instructions_omitted", workspaceDir }, REFUSALS[reason]);
  return undefined;
}

function readAgentsMd(workspaceDir: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(workspaceDir, "AGENTS.md"), AGENTS_MD_OPEN_FLAGS);
    if (!fs.fstatSync(fd).isFile()) return refuseAgentsMd(workspaceDir, "not_regular_file");
    // Bounded read, not a size check: the agent can grow the file between fstat and read.
    const buf = Buffer.alloc(MAX_AGENTS_MD_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead === buf.length) return refuseAgentsMd(workspaceDir, "too_large");
    const content = buf.toString("utf-8", 0, bytesRead).trim();
    // The scaffold's placeholder says nothing the agent can use.
    return content === AGENTS_MD_TEMPLATE.trim() ? undefined : content;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      log.debug({ workspaceDir }, "AGENTS.md not found — skipping");
    } else if (code === "ELOOP") {
      return refuseAgentsMd(workspaceDir, "not_regular_file");
    } else {
      log.warn({ err, workspaceDir }, "failed to read AGENTS.md — workspace instructions omitted");
    }
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function buildRestrictedNetworkInfo(domains: string[]): string {
  if (domains.length === 0) {
    return "Internet access: restricted, with no host allowed yet: every request gets a proxy 403 only the user can lift.";
  }
  return `Internet access: restricted to these exact hosts (a subdomain or redirect target needs its own entry); any other host gets a proxy 403 only the user can lift:
${domains.map((d) => `- ${d}`).join("\n")}`;
}

// Always present, on, restricted or off: the agent should never guess its network access.
function buildNetworkInfo(workspaceId: string): string {
  const ws = getStore().getWorkspace(workspaceId);
  const enabled = ws ? (ws.internetAccess ?? true) : false;
  const restricted = enabled ? enforcedDomains(ws?.domainAllowlist) : null;
  if (restricted) return buildRestrictedNetworkInfo(restricted);
  return enabled
    ? "Internet access: on."
    : "Internet access: off. The owner can turn it back on in the workspace settings.";
}

function buildDrivesInfo(workspaceId: string): string | undefined {
  const drives = getDrivesForWorkspace(workspaceId);
  if (!drives.length) return undefined;
  const list = drives.map(formatDriveLine).join("\n");
  return `# Connected drives (drive_terminal)
${list}
To hand work to another agent, pass the drive id and the path, not the content.`;
}

function buildMcpServersInfo(workspaceId: string): string | undefined {
  const servers = getMcpServersForWorkspace(workspaceId);
  if (!servers.length) return undefined;
  const blocks = servers.map(({ id, name }) => formatServerForPrompt(name, mcpServerDir(id)));
  return ["# Connected MCP servers (mcp_terminal)", ...blocks].join("\n\n");
}

function buildSecretsInfo(workspaceId: string): string | undefined {
  // No network means nothing for the proxy to inject into, so don't document secrets.
  const ws = getStore().getWorkspace(workspaceId);
  const enabled = ws ? (ws.internetAccess ?? true) : false;
  if (!enabled) return undefined;
  const secrets = listSecretMeta(workspaceId);
  if (!secrets.length) return undefined;
  const lines = secrets
    .map((s) => {
      const blocked = blockedHosts(s.domains, ws?.domainAllowlist);
      const note = blocked.length ? ` (blocked: ${blocked.join(", ")} not allowed)` : "";
      return `- ${s.name} → ${s.domains.join(", ")}${note}`;
    })
    .join("\n");
  return `# Secrets
Your environment holds placeholder tokens (don't print them); the proxy swaps in the real value only on HTTPS requests to these hosts:
${lines}
Use clients that honour the proxy variables. One that checks a key's format locally rejects the placeholder: call the HTTPS API instead.`;
}

// Only the count, the same one the app's badge shows: the agent runs `ps` when it needs the detail.
function buildBackgroundTasksInfo(workspaceId: string): string | undefined {
  const n = getContainers().listBackground(workspaceId).length;
  if (!n) return undefined;
  return `${n} background process${n === 1 ? " is" : "es are"} running in this workspace.`;
}

// Gathers everything per-workspace the system prompt needs. Pure read I/O; safe to call per request.
export function buildWorkspacePromptInputs(workspaceId: string, workspaceDir: string): WorkspacePromptInputs {
  return {
    agentsContent: readAgentsMd(workspaceDir),
    networkInfo: buildNetworkInfo(workspaceId),
    drivesInfo: buildDrivesInfo(workspaceId),
    mcpServersInfo: buildMcpServersInfo(workspaceId),
    secretsInfo: buildSecretsInfo(workspaceId),
    backgroundTasksInfo: buildBackgroundTasksInfo(workspaceId),
  };
}
