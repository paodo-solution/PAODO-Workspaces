// Route preamble helpers with one error contract (404, 429). Narrow with `instanceof`:
// const ws = requireWorkspace(id); if (ws instanceof NextResponse) return ws;
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getStore } from "@/lib/infra/services";
import { getDrive, type Drive } from "@/lib/drives/store";
import { getMcpServer, type McpServer } from "@/lib/mcpServers/store";
import type { Workspace } from "@/lib/workspace/types";
import {
  checkRateLimit,
  checkRateLimitPolicy,
  type RateLimitPolicy,
  type RateLimitResult,
} from "@/lib/infra/security/rateLimit";
import { getClientIp } from "@/lib/infra/realtime/clientIp";
import { createAuditLogger } from "@/lib/infra/logger";
import { throttleLog } from "@/lib/infra/logThrottle";
import { errorResponse } from "@/lib/api/errorResponse";

/** The NOT_FOUND body, naming what is missing (`workspace <id>`), so a nested path says which part failed. */
export function notFound(request: Request | undefined, what: string): NextResponse {
  return errorResponse("NOT_FOUND", `${what} not found`, { request });
}

const CANONICAL_WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Ids are lowercase UUIDs stored case-sensitively, so another spelling is refused here rather than
// becoming a misleading not-found.
export function workspaceIdParam(id: string, request?: Request): string | NextResponse {
  if (CANONICAL_WORKSPACE_ID.test(id)) return id;
  return errorResponse("INVALID_REQUEST", "workspace id must be a lowercase UUID", {
    request,
    details: { field: "workspaceId" },
  });
}

/** Validate and resolve a public workspace id, or return the shared 400/404 response. */
export function requireWorkspaceId(id: string, request?: Request): Workspace | NextResponse {
  const canonical = workspaceIdParam(id, request);
  if (canonical instanceof NextResponse) return canonical;
  return getStore().getWorkspace(canonical) ?? notFound(request, `workspace ${canonical}`);
}

/** Resolve a workspace by id, or a standard 404 Response to short-circuit the handler. */
export function requireWorkspace(id: string, request?: Request): Workspace | NextResponse {
  return getStore().getWorkspace(id) ?? notFound(request, `workspace ${id}`);
}

/** Resolve a drive by id, or a standard 404 Response to short-circuit the handler. */
export function requireDrive(id: string, request?: Request): Drive | NextResponse {
  return getDrive(id) ?? notFound(request, `drive ${id}`);
}

/** Resolve an MCP server by id, or a standard 404 Response to short-circuit the handler. */
export function requireMcpServer(id: string, request?: Request): McpServer | NextResponse {
  return getMcpServer(id) ?? notFound(request, `MCP server ${id}`);
}

const audit = createAuditLogger("api");

/** Apply a route-level IP policy and return a standard 429 response when it is exhausted. */
function rejection(rl: RateLimitResult, logContext: Record<string, unknown>, subject: string): Response | null {
  if (rl.ok) return null;
  // Throttled: a caller that keeps calling after exhausting its limit is rejected here every time.
  const suppressed = throttleLog("rate_limited");
  if (suppressed !== null) {
    audit.warn({ ...logContext, subject, event: "rate_limited", suppressed }, "rate limit exceeded");
  }
  return errorResponse("RATE_LIMITED", "Too Many Requests", {
    requestId: typeof logContext.requestId === "string" ? logContext.requestId : undefined,
    headers: {
      "Retry-After": String(rl.retryAfter),
      "RateLimit-Limit": String(rl.limit),
      "RateLimit-Remaining": String(rl.remaining),
    },
  });
}

export function rateLimited(
  req: NextRequest,
  opts?: {
    max?: number;
    bucket?: string;
    policy?: RateLimitPolicy;
    scope?: string;
    logContext?: Record<string, unknown>;
  },
): Response | null {
  const ip = getClientIp(req);
  const rl = opts?.policy
    ? checkRateLimitPolicy(ip, opts.policy, opts.scope)
    : checkRateLimit(ip, { max: opts?.max, bucket: opts?.bucket });
  return rejection(
    rl,
    { ...opts?.logContext, policy: opts?.policy, requestId: req.headers.get("x-request-id") ?? undefined },
    ip,
  );
}

/** Apply an authenticated workspace/principal quota without retaining the bearer secret. */
export function subjectRateLimited(
  subject: string,
  policy: RateLimitPolicy,
  opts?: { scope?: string; logContext?: Record<string, unknown> },
): Response | null {
  return rejection(checkRateLimitPolicy(subject, policy, opts?.scope), { ...opts?.logContext, policy }, subject);
}
