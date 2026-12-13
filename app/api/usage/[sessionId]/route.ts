// Full per-session usage detail (user input, reasoning text, tool args + output) for the
// dashboard drawer. Fetched lazily when a turn line is opened, so the main list stays light.
export const runtime = "nodejs";

import { type NextRequest, NextResponse } from "next/server";
import { driveDisplayName } from "@/lib/drives/store";
import { toolArgSummary } from "@/lib/transcript/toolDisplay";
import { getSessionDetail } from "@/lib/usage/queries";
import type { SessionDetailRecord } from "@/lib/usage/types";

/** Each tool call's one-line summary, written here as in the chat route: naming a drive takes the server. */
function withSummaries(detail: SessionDetailRecord): SessionDetailRecord {
  return {
    ...detail,
    turns: detail.turns.map((turn) => ({
      ...turn,
      toolCalls: turn.toolCalls.map((tc) => ({ ...tc, summary: toolArgSummary(tc.name, tc.args, driveDisplayName) })),
    })),
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  const detail = getSessionDetail(sessionId);
  return detail
    ? NextResponse.json(withSummaries(detail))
    : NextResponse.json({ error: "Usage session not found" }, { status: 404 });
}
