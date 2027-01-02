// Deletes one of an MCP server's third-party secrets.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { appErrorResponse, errorResponse } from "@/lib/api/errorResponse";
import { createLogger } from "@/lib/infra/logger";
import { deleteMcpServerSecret } from "@/lib/operations/mcpServers/access";

const log = createLogger("api").child({ route: "mcp-server-env-vars" });

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; name: string }> }) {
  const { id, name } = await params;
  try {
    return NextResponse.json({ ok: deleteMcpServerSecret(id, name) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const expected = appErrorResponse(err, req);
    if (expected) return expected;
    log.error(
      { event: "mcp_server_secret_delete_failed", outcome: "secret_not_deleted", err, mcpServerId: id },
      "failed to delete the secret",
    );
    return errorResponse("INTERNAL_ERROR", "failed to delete the secret", { request: req });
  }
}
