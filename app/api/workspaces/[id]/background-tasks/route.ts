// Background processes for the TopBar indicator, as the last scan left them: a read runs no `ps`.
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/api/guards";
import { getContainers } from "@/lib/infra/services";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ws = requireWorkspace(id, req);
  if (ws instanceof NextResponse) return ws;

  const tasks = (await getContainers().listBackgroundKnown(id)).map((t) => ({
    pgids: t.pgids,
    command: t.command,
    startedAt: t.startedAt,
  }));
  return NextResponse.json({ count: tasks.length, tasks });
}
