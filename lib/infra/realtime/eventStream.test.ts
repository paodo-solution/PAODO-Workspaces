// The shared live stream: `ready` first, only what `forward` keeps, a cap per kind, and every slot freed on close.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SSE_KEEPALIVE_MS } from "@/lib/agent/sse";
import { listenerCount, publish } from "./eventHub";
import { openEventStream, openEventStreamCount, type EventStreamOptions } from "./eventStream";

const decoder = new TextDecoder();
const request = (signal?: AbortSignal) => new Request("http://localhost/stream", { signal });
const options = (overrides: Partial<EventStreamOptions> = {}): EventStreamOptions => ({
  kind: "test",
  max: 2,
  ready: () => ({ type: "ready" }),
  ...overrides,
});

async function next(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const { value, done } = await reader.read();
  return done ? null : decoder.decode(value);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("openEventStream", () => {
  it("sends ready, then forwards only the events kept, and lets go of the hub on cancel", async () => {
    const forward: EventStreamOptions["forward"] = (event) => (event.type === "workspaces_changed" ? null : event);
    const reader = openEventStream(request(), options({ forward }))!.body!.getReader();
    expect(await next(reader)).toBe(`data: ${JSON.stringify({ type: "ready" })}\n\n`);

    publish({ type: "workspaces_changed" });
    publish({ type: "conversations_changed", workspaceId: "w1" });
    expect(await next(reader)).toBe(
      `data: ${JSON.stringify({ type: "conversations_changed", workspaceId: "w1" })}\n\n`,
    );

    await reader.cancel();
    expect(listenerCount()).toBe(0);
    expect(openEventStreamCount("test")).toBe(0);
  });

  it("caps each kind on its own and frees a slot on close", async () => {
    const onClose = vi.fn();
    const first = openEventStream(request(), options({ onClose }))!;
    const second = openEventStream(request(), options())!;
    expect(openEventStream(request(), options())).toBeNull();

    const other = openEventStream(request(), options({ kind: "other" }));
    expect(other).not.toBeNull();
    await other!.body!.cancel();

    await first.body!.cancel();
    expect(onClose).toHaveBeenCalledOnce();
    const again = openEventStream(request(), options())!;
    for (const response of [second, again]) await response.body!.cancel();
    expect(openEventStreamCount("test")).toBe(0);
    expect(listenerCount()).toBe(0);
  });

  it("ends the stream when its request is aborted, even before it opened", async () => {
    const controller = new AbortController();
    const reader = openEventStream(request(controller.signal), options())!.body!.getReader();
    await next(reader);
    controller.abort();
    expect(await next(reader)).toBeNull();

    const aborted = openEventStream(request(AbortSignal.abort()), options())!.body!.getReader();
    await next(aborted);
    expect(await next(aborted)).toBeNull();
    expect(openEventStreamCount("test")).toBe(0);
    expect(listenerCount()).toBe(0);
  });

  it("pings while allowed, and ends the stream once it is not", async () => {
    vi.useFakeTimers();
    let allowed = true;
    const reader = openEventStream(request(), options({ stillAllowed: () => allowed }))!.body!.getReader();
    await next(reader);

    vi.advanceTimersByTime(SSE_KEEPALIVE_MS);
    expect(await next(reader)).toBe(": ping\n\n");

    allowed = false;
    vi.advanceTimersByTime(SSE_KEEPALIVE_MS);
    expect(await next(reader)).toBeNull();
    expect(openEventStreamCount("test")).toBe(0);
  });

  it("takes no slot, listener or timer when ready throws", () => {
    vi.useFakeTimers();
    const ready = () => {
      throw new Error("boom");
    };
    expect(() => openEventStream(request(), options({ ready }))).toThrow("boom");
    expect(openEventStreamCount("test")).toBe(0);
    expect(listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
