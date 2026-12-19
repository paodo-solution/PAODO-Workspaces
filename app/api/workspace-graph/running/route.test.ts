// The graph's live run stream: `ready` first, only run events forwarded, and the listener dropped on close.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/agent/runBroker", () => ({
  runningConversations: () => [{ workspaceId: "w1", conversationId: "c1" }],
}));

import { MAX_GRAPH_RUN_STREAMS } from "@/lib/infra/limits";
import { listenerCount, publish } from "@/lib/infra/realtime/eventHub";
import { GET } from "./route";

const decoder = new TextDecoder();
const request = () => new Request("http://localhost/api/workspace-graph/running");

async function next(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const { value, done } = await reader.read();
  return done ? null : decoder.decode(value);
}

describe("GET /api/workspace-graph/running", () => {
  it("starts with what is running, then forwards run events and nothing else", async () => {
    const response = GET(request());
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    expect(await next(reader)).toBe(
      `data: ${JSON.stringify({ type: "ready", running: [{ workspaceId: "w1", conversationId: "c1" }] })}\n\n`,
    );

    publish({ type: "conversations_changed", workspaceId: "w1" });
    publish({ type: "workspaces_changed" });
    publish({ type: "run_ended", workspaceId: "w1", conversationId: "c1" });
    expect(await next(reader)).toBe(
      `data: ${JSON.stringify({ type: "run_ended", workspaceId: "w1", conversationId: "c1" })}\n\n`,
    );

    await reader.cancel();
    expect(listenerCount()).toBe(0);
  });

  it("answers 503 once every graph slot is taken", async () => {
    const open = Array.from({ length: MAX_GRAPH_RUN_STREAMS }, () => GET(request()));
    expect(GET(request()).status).toBe(503);
    for (const response of open) await response.body!.cancel();
    expect(listenerCount()).toBe(0);
  });

  it("lets go of a view whose request is aborted", async () => {
    const controller = new AbortController();
    const response = GET(new Request("http://localhost/api/workspace-graph/running", { signal: controller.signal }));
    const reader = response.body!.getReader();
    await next(reader);

    controller.abort();
    expect(await next(reader)).toBeNull();
    expect(listenerCount()).toBe(0);
  });
});
