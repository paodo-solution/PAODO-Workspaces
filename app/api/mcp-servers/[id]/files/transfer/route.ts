// CLI tar transport for an MCP server's files (shared core: lib/api/fileTransferRoutes.ts). PUT is the only way in
// for its code and tools, so what is saved is always complete.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { getFileTransfer, putFileTransfer } from "@/lib/api/fileTransferRoutes";
import { rateLimited, requireMcpServer } from "@/lib/api/guards";
import { defaultMcpServerSandbox } from "@/lib/infra/docker/defaultMcpServerSandbox";
import { mcpServerDir } from "@/lib/mcpServers/store";
import { checkServerFiles } from "@/lib/operations/mcpServers/checkFiles";
import type { FileBackend } from "@/lib/files/backend";

function backend(id: string): FileBackend {
  return {
    space: "mcp_server",
    dir: mcpServerDir(id),
    logContext: { mcpServerId: id, route: "mcp-server-files/transfer" },
    checkTransfer: checkServerFiles(defaultMcpServerSandbox, id),
  };
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return getFileTransfer(req, backend(id));
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const limited = rateLimited(req, { policy: "upload", scope: id, logContext: { mcpServerId: id } });
  if (limited) return limited;

  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return putFileTransfer(req, backend(id));
}
