// Runs one tool of an MCP server: its arguments are checked against tools.json before its code runs, its answer
// after. Who may call it is the caller's to check.
import { egressBlockMessage } from "@/lib/workspace/egressBlock";
import { formatSchemaErrors } from "@/lib/jsonSchema/formatErrors";
import {
  isOpenError,
  type IMcpServerSandbox,
  type IMcpServerSession,
  type ToolOutcome,
} from "@/lib/infra/docker/mcpServerSandbox";
import { SERVER_MOUNT } from "@/lib/infra/docker/mcpServerLauncher";
import { MCP_TOOL_TIMEOUT_MS } from "@/lib/infra/limits";
import { createLogger } from "@/lib/infra/logger";
import { readToolDefinition, type ToolDefinition } from "@/lib/mcpServers/files";
import { argumentProblems, toolSignature } from "@/lib/mcpServers/signature";
import { matchesSchema, toolSchemaValidator, tooBigToCheck } from "@/lib/mcpServers/schema";
import { accessOf, getMcpServer, mcpServerDir, type McpServer } from "@/lib/mcpServers/store";

const log = createLogger("mcpToolCall");

export type ToolCallFailure =
  | "unknown_server"
  | "unknown_tool"
  | "invalid_arguments"
  | "too_many_calls"
  | "tool_failed"
  | "invalid_answer"
  | "timed_out"
  | "interrupted"
  | "aborted"
  | "busy"
  | "unavailable";

/** The message is for the agent: what to do next, never a path or the server's code. */
export class ToolCallError extends Error {
  constructor(
    readonly reason: ToolCallFailure,
    message: string,
  ) {
    super(message);
    this.name = "ToolCallError";
  }
}

export interface ToolCall {
  serverId: string;
  tool: string;
  args: unknown;
}

/** One call in a cage of its own. */
export async function callTool(call: ToolCall, sandbox: IMcpServerSandbox, signal?: AbortSignal): Promise<unknown> {
  let session: IMcpServerSession | undefined;
  try {
    return await callToolWith(call, async () => (session = await sandbox.open(call.serverId, signal)));
  } finally {
    await session?.close();
  }
}

/** `openSession` is asked only once the call is known to be valid, so a wrong one costs no cage. */
export async function callToolWith(
  call: ToolCall,
  openSession: () => Promise<IMcpServerSession>,
  caller: Record<string, string> = {},
): Promise<unknown> {
  const startedAt = Date.now();
  const context = { ...caller, mcpServerId: call.serverId, tool: call.tool.slice(0, 128) };
  try {
    const result = await run(call, openSession);
    log.info(
      { event: "mcp_tool_called", outcome: "succeeded", ...context, durationMs: Date.now() - startedAt },
      "MCP tool called",
    );
    return result;
  } catch (err) {
    // The cause holds what the agent is not told: Node's own words, or the schema that failed.
    const reason = err instanceof ToolCallError ? err.reason : "unexpected";
    log.warn(
      { event: "mcp_tool_call_failed", outcome: reason, ...context, durationMs: Date.now() - startedAt, err },
      "MCP tool call failed",
    );
    throw err;
  }
}

async function run({ serverId, tool, args }: ToolCall, openSession: () => Promise<IMcpServerSession>) {
  const server = getMcpServer(serverId);
  if (!server) throw new ToolCallError("unknown_server", "This MCP server does not exist.");
  const definition = await readToolDefinition(mcpServerDir(serverId), tool);
  if (!definition) throw new ToolCallError("unknown_tool", `"${server.name}" has no tool named "${tool}".`);
  checkArguments(definition, args, server.name);

  const session = await openSession().catch((err) => {
    throw openFailure(err, server.name);
  });
  if (!session.functions.has(tool)) {
    throw new ToolCallError("unavailable", `"${tool}" has no code behind it. Its MCP server needs fixing.`);
  }
  const result = resultOf(await session.call(tool, args), tool, server);
  checkAnswer(definition, result);
  return result;
}

function compiled(definition: ToolDefinition, field: "inputSchema" | "outputSchema") {
  try {
    return toolSchemaValidator(definition[field]);
  } catch (cause) {
    throw withCause(new ToolCallError("unavailable", `"${definition.name}" is not defined correctly.`), cause);
  }
}

function matches(definition: ToolDefinition, validate: ReturnType<typeof compiled>, value: unknown): boolean {
  try {
    return matchesSchema(validate, value);
  } catch (cause) {
    throw withCause(new ToolCallError("unavailable", `"${definition.name}" could not be checked in time.`), cause);
  }
}

/** A server's folder in the catalogue, where a script starts, as bash reads it. */
const shellWord = (name: string): string => (/^\w[\w.-]*$/.test(name) ? name : `'${name.replaceAll("'", `'\\''`)}'`);

function checkArguments(definition: ToolDefinition, args: unknown, server: string): void {
  if (tooBigToCheck(args)) {
    throw new ToolCallError(
      "invalid_arguments",
      `Arguments for "${definition.name}" are too large or deeply nested. Send less data in one call.`,
    );
  }
  const validate = compiled(definition, "inputSchema");
  if (matches(definition, validate, args)) return;
  throw new ToolCallError(
    "invalid_arguments",
    `${definition.name}: ${argumentProblems(validate.errors)}. Use ${toolSignature(definition)}. ` +
      `Schema: cat ${shellWord(server)}/${definition.name}.json`,
  );
}

function checkAnswer(definition: ToolDefinition, result: unknown): void {
  if (tooBigToCheck(result)) {
    throw new ToolCallError("invalid_answer", `"${definition.name}" returned too large or deeply nested a value.`);
  }
  const validate = compiled(definition, "outputSchema");
  if (matches(definition, validate, result)) return;
  throw new ToolCallError(
    "invalid_answer",
    `"${definition.name}" ran, but its answer is not the one it promises: ${formatSchemaErrors(validate.errors)}.`,
  );
}

// The proxy refused the server's identity itself, as fetch, curl and Python word it: it is too old to know it.
const PROXY_OUTDATED = /(Proxy response \(|CONNECT tunnel failed, response |Tunnel connection failed: )407\b/;

function refusalReason(server: McpServer, error: string): string {
  if (PROXY_OUTDATED.test(error)) return "Update the credential proxy to use the internet with this MCP server.";
  return egressBlockMessage(accessOf(server), error, "", `the MCP server "${server.name}"`);
}

function resultOf(outcome: ToolOutcome, tool: string, server: McpServer): unknown {
  switch (outcome.outcome) {
    case "result":
      return outcome.result;
    case "error": {
      // The tool's own words, minus where its files are, after the reason when the server's settings are to blame.
      const refusal = refusalReason(server, outcome.error);
      const said = outcome.error.replaceAll(`${SERVER_MOUNT}/`, "");
      throw new ToolCallError("tool_failed", refusal ? `${refusal} The tool said: ${said}` : said);
    }
    case "timed_out":
      throw new ToolCallError("timed_out", `"${tool}" was stopped after ${MCP_TOOL_TIMEOUT_MS / 1000}s.`);
    case "out_of_memory":
      throw new ToolCallError("interrupted", `"${tool}" ran out of memory. It may have done part of its work.`);
    case "interrupted":
      throw new ToolCallError("interrupted", `"${tool}" was interrupted. It may have done part of its work.`);
    case "aborted":
      throw new ToolCallError("aborted", "Stopped.");
  }
}

function openFailure(err: unknown, server: string): unknown {
  if (!isOpenError(err)) return err;
  if (err.reason === "aborted") return new ToolCallError("aborted", "Stopped.");
  if (err.reason === "busy") return new ToolCallError("busy", "Too many MCP servers are running. Try again shortly.");
  return withCause(new ToolCallError("unavailable", `"${server}" could not start. It needs fixing.`), err);
}

const withCause = <E extends Error>(error: E, cause: unknown): E => Object.assign(error, { cause });
