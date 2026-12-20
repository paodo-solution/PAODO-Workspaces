// One SSE stream over the event hub for each route that follows the app live: `ready` first, then the events
// it forwards, a ping every keepalive. Streams are capped per kind, so one route can never crowd out another.
import { SSE_HEADERS, SSE_KEEPALIVE_MS } from "@/lib/agent/sse";
import { globalSingleton } from "../globalSingleton";
import { subscribe, type AppEvent } from "./eventHub";

const encoder = new TextEncoder();
const frame = (data: object) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
const PING = encoder.encode(": ping\n\n");
/** Unread bytes a client may fall behind by (hundreds of events) before it is let go. */
const QUEUE_BYTES = 64 * 1024;
/** Open streams by kind, released when each one closes. */
const openByKind = globalSingleton("eventStreams", () => new Map<string, number>());

export interface EventStreamOptions {
  /** Streams are counted per kind, and `max` caps that kind alone. */
  kind: string;
  max: number;
  /** The first frame, telling a (re)connected client where things stand. */
  ready: () => object;
  /** What to send for an event, or null to skip it; the event itself by default. */
  forward?: (event: AppEvent) => object | null;
  /** Checked at each keepalive; false ends the stream, after a lost sign-in for instance. */
  stillAllowed?: () => boolean;
  onClose?: () => void;
}

export function openEventStreamCount(kind: string): number {
  return openByKind.get(kind) ?? 0;
}

/** The stream's response, or null when `max` streams of this kind are already open. */
export function openEventStream(request: Request, options: EventStreamOptions): Response | null {
  const { kind, max, ready, forward = (event: AppEvent) => event, stillAllowed, onClose } = options;
  const open = openEventStreamCount(kind);
  if (open >= max) return null;
  // Built before anything is taken, so a `ready` that throws leaves no slot, listener or timer behind.
  const first = frame(ready());
  openByKind.set(kind, open + 1);

  let close = () => {};
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        // A client that stops reading is let go rather than queued for: it reconnects and gets a fresh `ready`.
        const send = (chunk: Uint8Array) => {
          if (closed) return;
          if ((controller.desiredSize ?? 1) <= 0) return close();
          controller.enqueue(chunk);
        };
        const unsubscribe = subscribe((event) => {
          const data = forward(event);
          if (data) send(frame(data));
        });
        const timer = setInterval(() => (stillAllowed && !stillAllowed() ? close() : send(PING)), SSE_KEEPALIVE_MS);
        timer.unref?.();
        close = () => {
          if (closed) return;
          closed = true;
          const left = openEventStreamCount(kind) - 1;
          if (left > 0) openByKind.set(kind, left);
          else openByKind.delete(kind);
          clearInterval(timer);
          unsubscribe();
          onClose?.();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        send(first);
        if (request.signal.aborted) close();
        else request.signal.addEventListener("abort", close);
      },
      cancel: () => close(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_BYTES }),
  );
  return new Response(stream, { headers: SSE_HEADERS });
}
