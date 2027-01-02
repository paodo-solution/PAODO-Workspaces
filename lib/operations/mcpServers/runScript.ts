// Runs an agent's script with its MCP servers. The `mcp` command decides nothing: every call is checked here, against
// the graph's links as they are at that moment.
import type { IMcpServerSandbox, IMcpServerSession } from "@/lib/infra/docker/mcpServerSandbox";
import { CATALOG_MOUNT, type Catalog } from "@/lib/infra/docker/mcpTerminalProgram";
import type { IMcpTerminalSandbox, TerminalResult } from "@/lib/infra/docker/mcpTerminalSandbox";
import { MCP_SCRIPT_MAX_CALLS } from "@/lib/infra/limits";
import { createLogger } from "@/lib/infra/logger";
import { readToolDefinitions } from "@/lib/mcpServers/files";
import { normalizeForUniqueness } from "@/lib/mcpServers/name";
import { toolSignature } from "@/lib/mcpServers/signature";
import { getMcpServersForWorkspace, mcpServerDir, type McpServer } from "@/lib/mcpServers/store";
import { callToolWith, ToolCallError } from "./callTool";

const log = createLogger("mcpScript");

export interface McpScript {
  workspaceId: string;
  script: string;
  signal?: AbortSignal;
}

export interface McpScriptDeps {
  terminal: IMcpTerminalSandbox;
  servers: IMcpServerSandbox;
}

const USAGE = "Usage: mcp call <server> <tool> '<json arguments>', or - to read them from stdin.";

const HELP = new Set(["help", "--help", "-h"]);

// The way in, not the details: arguments stay in the catalogue's files, read only when needed.
async function helpText(servers: McpServer[]): Promise<string> {
  const lists = await Promise.all(
    servers.map(async ({ id, name }) => {
      const tools = await readToolDefinitions(mcpServerDir(id));
      return [name, ...tools.map((tool) => `  ${toolSignature(tool)}: ${tool.title}`)].join("\n");
    }),
  );
  return [USAGE, ...lists, `A tool's arguments: cat ${CATALOG_MOUNT}/<server>/<tool>.json`].join("\n\n");
}

async function buildCatalog(servers: McpServer[]): Promise<Catalog> {
  const folders = await Promise.all(
    servers.map(async ({ id, name }) => {
      const tools = await readToolDefinitions(mcpServerDir(id));
      return [name, Object.fromEntries(tools.map((tool) => [tool.name, tool]))] as const;
    }),
  );
  return Object.fromEntries(folders);
}

export async function runMcpScript(input: McpScript, deps: McpScriptDeps): Promise<TerminalResult> {
  const { workspaceId, script, signal } = input;
  const calls = new ScriptCalls(workspaceId, deps.servers, signal);
  try {
    return await deps.terminal.run({
      workspaceId,
      script,
      catalog: await buildCatalog(getMcpServersForWorkspace(workspaceId)),
      onCommand: (argv) => calls.answer(argv),
      signal,
    });
  } finally {
    await calls.close();
  }
}

/** One script's calls. Each server gets one cage, opened at its first call and kept until the script ends. */
class ScriptCalls {
  private readonly sessions = new Map<string, Promise<IMcpServerSession>>();
  /** Every cage opened, the replaced ones included: the script ends once all are removed. */
  private readonly opened: Promise<IMcpServerSession>[] = [];
  private count = 0;
  private closed = false;

  constructor(
    private readonly workspaceId: string,
    private readonly sandbox: IMcpServerSandbox,
    private readonly signal?: AbortSignal,
  ) {}

  async answer(argv: string[]): Promise<{ ok: boolean; text: string }> {
    try {
      // Help and invalid commands count too: help reads every connected server's tools.
      this.count += 1;
      if (this.count > MCP_SCRIPT_MAX_CALLS) {
        throw new ToolCallError("too_many_calls", `One script can make ${MCP_SCRIPT_MAX_CALLS} calls at most.`);
      }
      if (argv.length === 0 || (argv.length === 1 && HELP.has(argv[0]))) {
        return { ok: true, text: await helpText(getMcpServersForWorkspace(this.workspaceId)) };
      }
      return { ok: true, text: JSON.stringify(await this.call(argv)) };
    } catch (err) {
      if (err instanceof ToolCallError) return { ok: false, text: `Error: ${err.message}` };
      log.error(
        { event: "mcp_command_failed", outcome: "error_returned", workspaceId: this.workspaceId, err },
        "mcp command failed unexpectedly",
      );
      return { ok: false, text: "Error: PAODO could not run this command." };
    }
  }

  private async call([verb, serverName, tool, json = "{}", ...rest]: string[]): Promise<unknown> {
    if (verb !== "call" || !serverName || !tool || rest.length) throw new ToolCallError("invalid_arguments", USAGE);
    const server = this.linkedServer(serverName);
    return callToolWith({ serverId: server.id, tool, args: parseArguments(json) }, () => this.session(server.id), {
      workspaceId: this.workspaceId,
    });
  }

  // Read at every call, so removing a link in the graph takes effect in the middle of a script.
  private linkedServer(name: string): McpServer {
    const servers = getMcpServersForWorkspace(this.workspaceId);
    const key = normalizeForUniqueness(name);
    const server = servers.find((candidate) => normalizeForUniqueness(candidate.name) === key);
    if (server) return server;
    const names = servers.map((candidate) => `"${candidate.name}"`).join(", ");
    throw new ToolCallError(
      "unknown_server",
      `No MCP server "${name}" is connected to this workspace. ${names ? `Connected: ${names}.` : "It has none."}`,
    );
  }

  private async session(serverId: string): Promise<IMcpServerSession> {
    const current = this.sessions.get(serverId);
    if (current && (await current).alive) return current;
    // Another call may have replaced the dead one while this one waited.
    const latest = this.sessions.get(serverId);
    if (latest && latest !== current) return latest;
    if (this.closed) throw new ToolCallError("interrupted", "The script has ended.");
    const opening = this.sandbox.open(serverId, this.signal);
    this.sessions.set(serverId, opening);
    this.opened.push(opening);
    opening.catch(() => {
      if (this.sessions.get(serverId) === opening) this.sessions.delete(serverId);
    });
    return opening;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      this.opened.map((opening) =>
        opening.then(
          (session) => session.close(),
          () => {},
        ),
      ),
    );
  }
}

function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    throw new ToolCallError("invalid_arguments", `The arguments are not valid JSON. ${USAGE}`);
  }
}
