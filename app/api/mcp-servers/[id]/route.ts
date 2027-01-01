// One MCP server: GET, PATCH name or instructions, DELETE (with its files). HTTP translation only; rules in
// lib/operations/mcpServers/manage.ts.
import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse, readJsonObject } from "@/lib/api/errorResponse";
import { defaultMcpServerNetworks } from "@/lib/infra/docker/defaultMcpServerSandbox";
import { createLogger } from "@/lib/infra/logger";
import { deleteMcpServer, readMcpServer, updateMcpServer } from "@/lib/operations/mcpServers/manage";

const log = createLogger("api").child({ route: "mcp-server" });

type Context = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Context) {
  const { id } = await params;
  try {
    return NextResponse.json(await readMcpServer(id), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_read_failed", outcome: "mcp_server_not_returned", err, mcpServerId: id },
      "failed to read MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to read MCP server", { request: req });
  }
}

export async function PATCH(req: NextRequest, { params }: Context) {
  const { id } = await params;
  const parsed = await readJsonObject(req);
  if (parsed instanceof Response) return parsed;
  try {
    return NextResponse.json(await updateMcpServer(id, parsed), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_update_failed", outcome: "mcp_server_update_not_persisted", err, mcpServerId: id },
      "failed to update MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to update MCP server", { request: req });
  }
}

export async function DELETE(req: NextRequest, { params }: Context) {
  const { id } = await params;
  try {
    return NextResponse.json({ ok: true, ...(await deleteMcpServer(id, defaultMcpServerNetworks)) });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_delete_failed", outcome: "mcp_server_not_deleted", err, mcpServerId: id },
      "failed to delete MCP server",
    );
    return errorResponse("INTERNAL_ERROR", "failed to delete MCP server", { request: req });
  }
}
