// File content CRUD for a drive (GET, PUT, PATCH move, DELETE) over the shared modules, with a bare backend:
// no snapshots, no container.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { requireDrive } from "@/lib/api/guards";
import { driveContentDir } from "@/lib/drives/store";
import { getFileContent, putFileContent, deleteFileContent } from "@/lib/api/fileContentRoutes";
import { moveFileContent } from "@/lib/files/move";
import type { FileBackend } from "@/lib/files/backend";

function backend(id: string): FileBackend {
  return { space: "drive", dir: driveContentDir(id), logContext: { driveId: id, route: "drive-files/content" } };
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const drive = requireDrive(id, req);
  if (drive instanceof NextResponse) return drive;
  return getFileContent(req, backend(id));
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const drive = requireDrive(id, req);
  if (drive instanceof NextResponse) return drive;
  return putFileContent(req, backend(id));
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const drive = requireDrive(id, req);
  if (drive instanceof NextResponse) return drive;
  return moveFileContent(req, backend(id));
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const drive = requireDrive(id, req);
  if (drive instanceof NextResponse) return drive;
  return deleteFileContent(req, backend(id));
}
