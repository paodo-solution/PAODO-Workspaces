// One file of an MCP server. Read only: files are saved together, through files/transfer, which checks them.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getFileContent } from "@/lib/api/fileContentRoutes";
import { requireMcpServer } from "@/lib/api/guards";
import { mcpServerDir } from "@/lib/mcpServers/store";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return getFileContent(req, {
    space: "mcp_server",
    dir: mcpServerDir(id),
    logContext: { mcpServerId: id, route: "mcp-server-files/content" },
  });
}
