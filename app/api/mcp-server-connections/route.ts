// MCP server↔workspace links: GET, POST, DELETE. HTTP translation only; rules in
// lib/operations/mcpServers/connect.ts.
import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse, readJsonObject } from "@/lib/api/errorResponse";
import { createLogger } from "@/lib/infra/logger";
import { listMcpServerConnections } from "@/lib/mcpServers/connections";
import { connectMcpServerToWorkspace, disconnectMcpServerFromWorkspace } from "@/lib/operations/mcpServers/connect";

const log = createLogger("api").child({ route: "mcp-server-connections" });

export function GET(req: NextRequest) {
  try {
    return NextResponse.json(listMcpServerConnections(), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    log.error(
      { event: "mcp_server_connection_list_failed", outcome: "mcp_server_connections_not_returned", err },
      "failed to list MCP server links",
    );
    return errorResponse("INTERNAL_ERROR", "failed to list MCP server links", { request: req });
  }
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonObject(req);
  if (parsed instanceof Response) return parsed;
  try {
    return NextResponse.json(connectMcpServerToWorkspace(parsed), { status: 201 });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_connect_failed", outcome: "mcp_server_connection_not_persisted", err },
      "failed to connect MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to connect MCP server", { request: req });
  }
}

export async function DELETE(req: NextRequest) {
  const parsed = await readJsonObject(req);
  if (parsed instanceof Response) return parsed;
  try {
    return NextResponse.json(disconnectMcpServerFromWorkspace(parsed));
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_disconnect_failed", outcome: "mcp_server_connection_not_removed", err },
      "failed to disconnect MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to disconnect MCP server", { request: req });
  }
}
