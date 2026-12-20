// The calling VS Code device follows the app live: one SSE stream of "something changed" signals, after a
// `ready` that carries what is running. The device is checked again every keepalive, so a lost sign-in ends it.
export const runtime = "nodejs";

import { errorResponse } from "@/lib/api/errorResponse";
import { deviceIdFromRequest } from "@/lib/api/deviceAuth";
import { runningConversations } from "@/lib/agent/runBroker";
import { globalSingleton } from "@/lib/infra/globalSingleton";
import { MAX_DEVICE_EVENT_STREAMS, MAX_EVENT_STREAMS_PER_DEVICE } from "@/lib/infra/limits";
import { openEventStream } from "@/lib/infra/realtime/eventStream";

/** Open streams per device id, released when each one closes. */
const perDevice = globalSingleton("connectEventStreams", () => new Map<string, number>());

function release(deviceId: string) {
  const left = (perDevice.get(deviceId) ?? 1) - 1;
  if (left > 0) perDevice.set(deviceId, left);
  else perDevice.delete(deviceId);
}

export function GET(request: Request) {
  const deviceId = deviceIdFromRequest(request);
  if (!deviceId) return errorResponse("UNAUTHORIZED", "Sign in again", { request });
  const open = perDevice.get(deviceId) ?? 0;
  if (open >= MAX_EVENT_STREAMS_PER_DEVICE) {
    return errorResponse("RATE_LIMITED", "Too many live connections from this VS Code; close a window", { request });
  }
  perDevice.set(deviceId, open + 1);

  let response: Response | null = null;
  try {
    response = openEventStream(request, {
      kind: "device",
      max: MAX_DEVICE_EVENT_STREAMS,
      ready: () => ({ type: "ready", running: runningConversations() }),
      stillAllowed: () => deviceIdFromRequest(request) !== null,
      onClose: () => release(deviceId),
    });
  } finally {
    // Not opened (refused or threw), so onClose will never run: give the device's slot back here.
    if (!response) release(deviceId);
  }
  if (response) return response;
  return errorResponse("SERVICE_UNAVAILABLE", "Too many live connections; try again shortly", { request });
}
