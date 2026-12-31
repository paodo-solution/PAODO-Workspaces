// An MCP server's third-party secrets: GET lists them, POST stores one. A value goes in and never comes back out.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse, readJsonObject } from "@/lib/api/errorResponse";
import { createLogger } from "@/lib/infra/logger";
import { listMcpServerSecrets, storeMcpServerSecret } from "@/lib/operations/mcpServers/access";

const log = createLogger("api").child({ route: "mcp-server-env-vars" });
const NO_STORE = { "Cache-Control": "no-store" } as const;

type Context = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Context) {
  const { id } = await params;
  try {
    return NextResponse.json(listMcpServerSecrets(id), { headers: NO_STORE });
  } catch (err) {
    return failed(err, req, id, "failed to list the secrets");
  }
}

export async function POST(req: NextRequest, { params }: Context) {
  const { id } = await params;
  const body = await readJsonObject(req);
  if (body instanceof Response) return body;
  try {
    return NextResponse.json(storeMcpServerSecret(id, body), { headers: NO_STORE });
  } catch (err) {
    return failed(err, req, id, "failed to store the secret");
  }
}

function failed(err: unknown, req: NextRequest, mcpServerId: string, message: string) {
  const expected = appErrorResponse(err, req);
  if (expected) return expected;
  log.error({ event: "mcp_server_secret_failed", outcome: "request_failed", err, mcpServerId }, message);
  return errorResponse("INTERNAL_ERROR", message, { request: req });
}
