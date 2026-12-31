// mcp_terminal: one bash script that explores and calls the workspace's MCP servers, in a throwaway terminal.
// lib/operations/mcpServers/runScript.ts checks every call it makes.
import { StructuredTool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";
import type { TerminalResult } from "@/lib/infra/docker/mcpTerminalSandbox";
import { RESERVED_FREE_BYTES } from "@/lib/infra/storage/diskSpace";
import {
  formatOutputBytes,
  MCP_TERMINAL_MAX_SCRIPT_BYTES,
  MCP_TERMINAL_MEMORY,
  PLACE_WAIT_MS,
  MCP_TERMINAL_TIMEOUT_S,
} from "@/lib/infra/limits";
import { runMcpScript, type McpScriptDeps } from "@/lib/operations/mcpServers/runScript";
import { cageOutputLines } from "./cageOutput";

const schema = z.object({ command: z.string().describe("Bash script.") });

const UNFINISHED = "Calls it was making may have done part of their work.";

// A failure leads, so the agent reads it first and classifyToolStatus marks the call failed.
export function formatMcpTerminalResult(result: TerminalResult): string {
  const failure = failureLine(result);
  const lines = [...(failure ? [failure] : []), ...cageOutputLines(result)];
  return lines.length ? lines.join("\n") : "Script succeeded with no output.";
}

function failureLine({ outcome, code }: TerminalResult): string | undefined {
  switch (outcome) {
    case "exited":
      if (code === 0) return undefined;
      if (code === 137) {
        return `Error: script killed, most likely out of memory (the terminal has ${MCP_TERMINAL_MEMORY.toUpperCase()}B).`;
      }
      return `Error: script exited with code ${code}.`;
    case "aborted":
      return "[killed] Stopped by user.";
    case "timed_out":
      return `Error: script stopped after ${MCP_TERMINAL_TIMEOUT_S}s, its time limit. ${UNFINISHED}`;
    case "failed":
      return `Error: the terminal ended before the script did. ${UNFINISHED}`;
    case "disk_full":
      return (
        `Error: disk full. Under ${formatOutputBytes(RESERVED_FREE_BYTES)} free on the server: scripts are stopped, and ` +
        "a file being written may be incomplete. Ask the user to free up space."
      );
    case "busy":
      return `Error: PAODO is running as many scripts as it can, and no place freed up in ${PLACE_WAIT_MS / 60_000} minutes. Nothing ran. Try again later.`;
    case "not_started":
      return "Error: the MCP terminal could not start.";
    case "script_too_long":
      return (
        `Error: the script is over ${formatOutputBytes(MCP_TERMINAL_MAX_SCRIPT_BYTES)}, so it did not run. ` +
        "Put its data in a file under /workspace."
      );
    default:
      return unhandled(outcome);
  }
}

/** A new outcome without a case narrows to `never` here, so it fails the build instead of the agent. */
function unhandled(outcome: never): never {
  throw new Error(`unhandled mcp_terminal outcome: ${String(outcome)}`);
}

export class McpTerminalTool extends StructuredTool<typeof schema> {
  name = "mcp_terminal";
  description =
    "Run a bash script in a folder of your connected MCP servers: one directory per server, one JSON file per tool. " +
    "`mcp call <server> <tool> '<json>'` runs a tool. Your files are in /workspace. No network.";
  schema = schema;

  constructor(
    private readonly workspaceId: string,
    private readonly sandboxes: McpScriptDeps,
  ) {
    super();
  }

  protected async _call(
    { command }: z.infer<typeof schema>,
    _runManager?: unknown,
    config?: RunnableConfig,
  ): Promise<string> {
    if (!command.trim()) return "Error: command is empty";
    const { workspaceId } = this;
    return formatMcpTerminalResult(
      await runMcpScript({ workspaceId, script: command, signal: config?.signal }, this.sandboxes),
    );
  }
}
