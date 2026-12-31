// An MCP server's internet access and allowed domains, on the wire like a workspace's. HTTP translation only; rules
// in lib/operations/mcpServers/access.ts.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse, readJsonObject } from "@/lib/api/errorResponse";
import { createLogger } from "@/lib/infra/logger";
import { readMcpServerAccess, updateMcpServerAccess } from "@/lib/operations/mcpServers/access";

const log = createLogger("api").child({ route: "mcp-server-internet-access" });
const NO_STORE = { "Cache-Control": "no-store" } as const;

type Context = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Context) {
  const { id } = await params;
  try {
    return NextResponse.json(readMcpServerAccess(id), { headers: NO_STORE });
  } catch (err) {
    return failed(err, req, id, "failed to read internet access");
  }
}

export async function PATCH(req: NextRequest, { params }: Context) {
  const { id } = await params;
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  try {
    return NextResponse.json(updateMcpServerAccess(id, body), { headers: NO_STORE });
  } catch (err) {
    return failed(err, req, id, "failed to update internet access");
  }
}

function failed(err: unknown, req: NextRequest, mcpServerId: string, message: string) {
  const expected = appErrorResponse(err, req);
  if (expected) return expected;
  log.error({ event: "mcp_server_access_failed", outcome: "request_failed", err, mcpServerId }, message);
  return errorResponse("INTERNAL_ERROR", message, { request: req });
}
