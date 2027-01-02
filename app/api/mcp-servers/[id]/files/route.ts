// An MCP server's file tree. Query contract: lib/api/fileTreeRoutes.ts.
import { NextResponse } from "next/server";
import { getFileTree } from "@/lib/api/fileTreeRoutes";
import { requireMcpServer } from "@/lib/api/guards";
import { mcpServerDir } from "@/lib/mcpServers/store";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return getFileTree(req, {
    space: "mcp_server",
    dir: mcpServerDir(id),
    logContext: { mcpServerId: id, route: "mcp-server-files" },
  });
}
