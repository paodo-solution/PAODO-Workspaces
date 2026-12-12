// Every system-prompt path gathers AGENTS.md and the drives block here, so none can miss drive instructions.

import fs from "fs";
import path from "path";
import { MAX_AGENTS_MD_BYTES } from "../infra/limits";
import { createLogger } from "../infra/logger";
import { getDrivesForWorkspace, formatDriveLine, isDriveWritable } from "@/lib/drives/store";
import { listSecretMeta } from "../infra/security/workspaceSecretStore";
import { getContainers, getStore } from "../infra/services";
import { blockedHosts, enforcedDomains } from "../workspace/domain";

const log = createLogger("promptContext");

export interface WorkspacePromptInputs {
  agentsContent?: string;
  networkInfo?: string;
  drivesInfo?: string;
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
    return buf.toString("utf-8", 0, bytesRead).trim();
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
    return `# Internet access — RESTRICTED, NO ALLOWED DOMAIN
Internet access is restricted to allowed domains, but none is set, so every host gets a proxy 403, package registries included. Don't retry; tell the user which exact host to add.`;
  }
  return `# Internet access — RESTRICTED
Only these hosts are reachable, matched exactly (subdomains and redirect targets like www. need their own entry):
${domains.map((d) => `- ${d}`).join("\n")}
Any other host, package registries included, gets a proxy 403. Don't retry it; tell the user which exact host to add.`;
}

// Always present, on, restricted or off: the agent should never guess its network access.
function buildNetworkInfo(workspaceId: string): string {
  const ws = getStore().getWorkspace(workspaceId);
  const enabled = ws ? (ws.internetAccess ?? true) : false;
  const restricted = enabled ? enforcedDomains(ws?.domainAllowlist) : null;
  if (restricted) return buildRestrictedNetworkInfo(restricted);
  return enabled
    ? `# Internet access
This workspace has internet access. \`http_get\` fetches public URLs; \`apt_install\` installs system packages; \`npm\`/\`pip3\`/\`git\` work normally from execute_command.`
    : `# Internet access — DISABLED
This workspace has NO internet access. Its container has no network route out. \`http_get\` and \`apt_install\` are not available as tools. Any \`curl\`/\`wget\`/\`npm install\`/\`pip install\`/\`git clone\` against an external host from execute_command will fail immediately — do not retry them, they cannot succeed until the workspace owner re-enables internet access in the UI. Work only with what's already installed in the workspace — anything installed while internet access was on is still there, since the workspace is persistent.`;
}

function buildDrivesInfo(workspaceId: string): string | undefined {
  const drives = getDrivesForWorkspace(workspaceId);
  if (!drives.length) return undefined;
  const list = drives.map(formatDriveLine).join("\n");
  const anyWritable = drives.some(isDriveWritable);
  const writing = anyWritable
    ? `Read-only drives refuse any change. On a writable drive, push mode copies your results in from /workspace, and explore mode changes files in place (mv, rm, sed -i): immediate and final, with no history. A push ends with the existing files it overwrote or deleted; cp --update=none keeps them.
After pushing a file to a drive, delete your local copy so no stale copy is left behind.`
    : "These drives are read-only for you: you cannot change their files, and push is refused.";
  return `# Connected drives
Your workspace is your local machine. Drives are shared spaces that other agents use too:
${list}
Work with a drive through drive_terminal, which runs a shell command with the drive as its current directory; start with \`tree -L 2\` in explore mode to see its layout. To work on files with your usual tools, copy them into your workspace in pull mode: cp, or jq and python3 to extract only what you need into /workspace.
${writing}
When handing work to another agent, pass the drive id and the file path — not the file contents.
Pull into downloads/<drive-name>/ unless you need the files elsewhere. downloads/ is disposable — clean it up before ending your turn.
Need to keep a file? Move it out of downloads/ into the workspace. Anything left inside downloads/ when you finish must be deleted.`;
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
  return `# Available Secrets
These are injected into your shell environment as opaque proxy tokens — use them directly and never print them. The credential proxy swaps in the real value only on outgoing HTTPS requests to the listed hosts, so reference the variable normally:
${lines}
Use clients that honour the standard proxy environment variables. Do not validate a secret's format locally. If a CLI rejects it before making a request, use that service's HTTPS API or SDK instead; the proxy can substitute the token only after a request is sent.`;
}

// Background tasks from earlier turns, so a later run can read or stop them and knows which ports are taken.
function buildBackgroundTasksInfo(workspaceId: string): string | undefined {
  const tasks = getContainers().listBackground(workspaceId);
  if (!tasks.length) return undefined;
  const lines = tasks.map((t) => `- ${t.taskId}: \`${t.command}\` → log: ${t.logFile}`).join("\n");
  return `# Running background tasks
These are processes running in your container right now:
${lines}`;
}

// Gathers everything per-workspace the system prompt needs. Pure read I/O; safe to call per request.
export function buildWorkspacePromptInputs(workspaceId: string, workspaceDir: string): WorkspacePromptInputs {
  return {
    agentsContent: readAgentsMd(workspaceDir),
    networkInfo: buildNetworkInfo(workspaceId),
    drivesInfo: buildDrivesInfo(workspaceId),
    secretsInfo: buildSecretsInfo(workspaceId),
    backgroundTasksInfo: buildBackgroundTasksInfo(workspaceId),
  };
}
