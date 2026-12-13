// Full per-session usage detail (user input, reasoning text, tool args + output) for the
// dashboard drawer. Fetched lazily when a turn line is opened, so the main list stays light.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { driveNamer } from "@/lib/drives/store";
import { describeToolCall } from "@/lib/transcript/toolDisplay";
import { getSessionDetail } from "@/lib/usage/queries";
import type { SessionDetailRecord, SessionDetailView } from "@/lib/usage/types";

/** Each tool call with its label and summary, written here as in the chat route: naming a drive takes the server. */
function toView(detail: SessionDetailRecord): SessionDetailView {
  const driveName = driveNamer(detail.session.workspaceId);
  return {
    ...detail,
    turns: detail.turns.map((turn) => ({
      ...turn,
      toolCalls: turn.toolCalls.map((tc) => ({ ...tc, ...describeToolCall(tc.name, tc.args, driveName) })),
    })),
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  const detail = getSessionDetail(sessionId);
  return detail
    ? NextResponse.json(toView(detail))
    : NextResponse.json({ error: "Usage session not found" }, { status: 404 });
}
