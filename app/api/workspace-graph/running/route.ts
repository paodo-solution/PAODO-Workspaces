// The graph page follows which agents are running: a `ready` with every running conversation, then each
// run_started / run_ended (ids only). Browser auth like every /api route; the VS Code stream is separate.
export const runtime = "nodejs";

import { errorResponse } from "@/lib/api/errorResponse";
import { runningConversations } from "@/lib/agent/runBroker";
import { MAX_GRAPH_RUN_STREAMS } from "@/lib/infra/limits";
import { openEventStream } from "@/lib/infra/realtime/eventStream";

export function GET(request: Request) {
  const response = openEventStream(request, {
    kind: "graph-runs",
    max: MAX_GRAPH_RUN_STREAMS,
    ready: () => ({ type: "ready", running: runningConversations() }),
    forward: (event) => (event.type === "run_started" || event.type === "run_ended" ? event : null),
  });
  return response ?? errorResponse("SERVICE_UNAVAILABLE", "Too many live connections; try again shortly", { request });
}
