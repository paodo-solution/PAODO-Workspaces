// MCP server collection: GET lists, POST creates. HTTP translation only; rules in
// lib/operations/mcpServers/manage.ts.
import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse, readJsonObject } from "@/lib/api/errorResponse";
import { createLogger } from "@/lib/infra/logger";
import { createMcpServer, listMcpServers } from "@/lib/operations/mcpServers/manage";

const log = createLogger("api").child({ route: "mcp-servers" });

export function GET(req: NextRequest) {
  try {
    return NextResponse.json(listMcpServers(), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    log.error(
      { event: "mcp_server_list_failed", outcome: "mcp_servers_not_returned", err },
      "failed to list MCP servers",
    );
    return errorResponse("INTERNAL_ERROR", "failed to list MCP servers", { request: req });
  }
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonObject(req);
  if (parsed instanceof Response) return parsed;
  try {
    return NextResponse.json(createMcpServer(parsed), { status: 201 });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_create_failed", outcome: "mcp_server_not_created", err, name: parsed.name },
      "failed to create MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to create MCP server", { request: req });
  }
}
