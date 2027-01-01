// One file of an MCP server: GET, and DELETE once the files left are checked. There is no PUT: files are saved
// together, through files/transfer, which checks them.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { deleteFileContent, getFileContent } from "@/lib/api/fileContentRoutes";
import { requireMcpServer } from "@/lib/api/guards";
import { defaultMcpServerSandbox } from "@/lib/infra/docker/defaultMcpServerSandbox";
import type { FileBackend } from "@/lib/files/backend";
import { mcpServerDir } from "@/lib/mcpServers/store";
import { checkServerRemoval } from "@/lib/operations/mcpServers/checkFiles";

function backend(id: string): FileBackend {
  return {
    space: "mcp_server",
    dir: mcpServerDir(id),
    logContext: { mcpServerId: id, route: "mcp-server-files/content" },
    checkRemoval: checkServerRemoval(defaultMcpServerSandbox, id),
  };
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return getFileContent(req, backend(id));
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const server = requireMcpServer(id, req);
  if (server instanceof NextResponse) return server;
  return deleteFileContent(req, backend(id));
}
