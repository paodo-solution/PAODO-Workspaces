// The Caddyfile and the app must allow exactly the same method/path pairs: a narrower gateway is a silent
// edge 404 (it once hid six CLI commands). Its patterns use only RE2/JS-identical syntax, so JS runs them.
import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { isDeviceRouteAllowed } from "./security/deviceAccessPolicy";
import { isPlatformRouteAllowed } from "./security/platformAccessPolicy";

const CADDYFILE = path.resolve(__dirname, "../../deploy/caddy/Caddyfile");

// Each Caddyfile matcher as the method/path pair it admits; one `method` plus one `path_regexp` mirrors the
// policy's method-plus-pathname rules.
function gatewayMatchers(): Array<{ name: string; method: string; pattern: RegExp }> {
  const source = fs.readFileSync(CADDYFILE, "utf-8");
  const matchers: Array<{ name: string; method: string; pattern: RegExp }> = [];
  const blocks = source.matchAll(/^\t*@(\w+)\s*\{([^}]*)\}/gm);
  for (const [, name, body] of blocks) {
    const method = /^\s*method\s+(\S+)\s*$/m.exec(body)?.[1];
    const pattern = /^\s*path_regexp\s+\S+\s+(\S+)\s*$/m.exec(body)?.[1];
    if (!method || !pattern) throw new Error(`@${name} is not a method + path_regexp pair`);
    matchers.push({ name, method, pattern: new RegExp(pattern) });
  }
  if (matchers.length === 0) throw new Error("parsed no named matchers — the Caddyfile shape changed");
  return matchers;
}

// Forwarded routes no token policy lists: they authenticate in the handler (a workspace key, or the code or
// refresh token in VS Code's token request), so they are excluded from the comparison.
const ROUTE_AUTHENTICATED = new Set(["workspaceAgent", "workspaceMcp", "connectToken"]);

/** What the app lets some token reach: the CLI key's routes plus the VS Code device's. */
function policyAllows(method: string, pathname: string): boolean {
  return isPlatformRouteAllowed(method, pathname) || isDeviceRouteAllowed(method, pathname);
}

function gatewayAllows(matchers: ReturnType<typeof gatewayMatchers>, method: string, pathname: string): boolean {
  return matchers.some((m) => !ROUTE_AUTHENTICATED.has(m.name) && m.method === method && m.pattern.test(pathname));
}

const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"];

const ID = "b6b8b4f1-0000-4000-8000-000000000000";

// Every /api route the app serves, plus near-misses a sloppy regex would pass: collection verb on a member,
// member verb on the collection, an id containing a slash, a trailing segment after an allowed leaf.
const PATHS = [
  "/",
  "/api",
  "/api/status",
  "/api/status/x",
  "/api/models",
  "/api/models/x",
  "/api/contract",
  "/api/contract/x",
  "/api/connections",
  "/api/connections/link_1",
  "/api/connections/link_1/x",
  "/api/usage",
  `/api/usage/${ID}`,
  "/api/agent",
  "/api/drives",
  `/api/drives/${ID}`,
  `/api/drives/${ID}/files`,
  `/api/drives/${ID}/files/content`,
  `/api/drives/${ID}/files/transfer`,
  // A drive's browser transports, probed to prove they stay UI-only on this collection too.
  `/api/drives/${ID}/files/upload`,
  `/api/drives/${ID}/files/download`,
  // An MCP server's settings page and secrets, and the graph's own links, are probed to prove they stay UI-only.
  "/api/mcp-servers",
  "/api/mcp-server-connections",
  `/api/mcp-servers/${ID}`,
  `/api/mcp-servers/${ID}/files`,
  `/api/mcp-servers/${ID}/files/content`,
  `/api/mcp-servers/${ID}/files/transfer`,
  `/api/mcp-servers/${ID}/internet-access`,
  `/api/mcp-servers/${ID}/env-vars`,
  `/api/mcp-servers/${ID}/env-vars/x`,
  "/api/drive-connections",
  "/api/drive-connections/x",
  "/api/workspace-graph",
  "/api/workspace-graph/edges",
  "/api/workspace-graph/edges/x",
  "/api/settings/cli-access",
  "/api/settings/vscode-access",
  "/api/connect/token",
  "/api/connect/session",
  "/api/connect/session/x",
  "/api/connect/events",
  "/api/connect/events/x",
  "/connect/vscode",
  "/api/workspaces",
  "/api/workspaces/",
  `/api/workspaces/${ID}`,
  `/api/workspaces/${ID}/`,
  `/api/workspaces/${ID}/agent`,
  `/api/workspaces/${ID}/mcp`,
  `/api/workspaces/${ID}/api-key`,
  `/api/workspaces/${ID}/api-key/x`,
  `/api/workspaces/${ID}/mcp-config`,
  `/api/workspaces/${ID}/mcp-config/x`,
  `/api/workspaces/${ID}/chat`,
  `/api/workspaces/${ID}/conversations`,
  `/api/workspaces/${ID}/conversations/initial`,
  `/api/workspaces/${ID}/conversations/${ID}`,
  `/api/workspaces/${ID}/conversations/${ID}/stop`,
  `/api/workspaces/${ID}/conversations/x`,
  `/api/workspaces/${ID}/conversations/x/stop`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions/${ID}`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/x`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/calls`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/calls/${ID}`,
  `/api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/calls/${ID}/x`,
  `/api/workspaces/${ID}/diff`,
  `/api/workspaces/${ID}/env-vars`,
  `/api/workspaces/${ID}/env-vars/API_KEY`,
  `/api/workspaces/${ID}/files`,
  `/api/workspaces/${ID}/files/content`,
  `/api/workspaces/${ID}/files/transfer`,
  // These two exist and must stay UI-only, so they are probed to prove the gateway refuses them.
  `/api/workspaces/${ID}/files/download`,
  `/api/workspaces/${ID}/files/upload`,
  `/api/workspaces/${ID}/history`,
  `/api/workspaces/${ID}/internet-access`,
  `/api/workspaces/${ID}/restore`,
  `/api/workspaces/${ID}/schedule`,
  `/api/workspaces/${ID}/../${ID}`,
  "/ws",
  "/settings",
];

describe("public gateway allowlist", () => {
  it("forwards exactly the method/path pairs the token policies authorize", () => {
    const matchers = gatewayMatchers();
    const disagreements: string[] = [];

    for (const method of METHODS) {
      for (const pathname of PATHS) {
        const edge = gatewayAllows(matchers, method, pathname);
        const app = policyAllows(method, pathname);
        if (edge !== app) {
          disagreements.push(
            `${method} ${pathname}: gateway ${edge ? "forwards" : "refuses"}, policy ${app ? "allows" : "denies"}`,
          );
        }
      }
    }

    expect(disagreements).toEqual([]);
  });

  it("covers every policy rule, so the corpus cannot pass by matching nothing", () => {
    const matchers = gatewayMatchers();
    const forwarded = METHODS.flatMap((method) =>
      PATHS.filter((pathname) => gatewayAllows(matchers, method, pathname)).map((pathname) => `${method} ${pathname}`),
    );
    expect(forwarded.sort()).toEqual([
      "DELETE /api/connect/session",
      "DELETE /api/connections/link_1",
      "DELETE /api/drive-connections",
      `DELETE /api/drives/${ID}`,
      `DELETE /api/drives/${ID}/files/content`,
      `DELETE /api/mcp-servers/${ID}`,
      `DELETE /api/mcp-servers/${ID}/files/content`,
      "DELETE /api/workspace-graph/edges",
      `DELETE /api/workspaces/${ID}`,
      `DELETE /api/workspaces/${ID}/api-key`,
      `DELETE /api/workspaces/${ID}/files/content`,
      `DELETE /api/workspaces/${ID}/mcp-config`,
      "GET /api/connect/events",
      "GET /api/connect/session",
      "GET /api/connections",
      "GET /api/contract",
      "GET /api/drive-connections",
      "GET /api/drives",
      `GET /api/drives/${ID}`,
      `GET /api/drives/${ID}/files`,
      `GET /api/drives/${ID}/files/content`,
      `GET /api/drives/${ID}/files/transfer`,
      "GET /api/mcp-servers",
      `GET /api/mcp-servers/${ID}`,
      `GET /api/mcp-servers/${ID}/files`,
      `GET /api/mcp-servers/${ID}/files/content`,
      `GET /api/mcp-servers/${ID}/files/transfer`,
      "GET /api/models",
      "GET /api/status",
      "GET /api/workspace-graph",
      "GET /api/workspaces",
      `GET /api/workspaces/${ID}`,
      `GET /api/workspaces/${ID}/conversations`,
      `GET /api/workspaces/${ID}/conversations/${ID}`,
      `GET /api/workspaces/${ID}/conversations/${ID}/sessions`,
      `GET /api/workspaces/${ID}/conversations/${ID}/sessions/${ID}`,
      `GET /api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/calls`,
      `GET /api/workspaces/${ID}/conversations/${ID}/sessions/${ID}/calls/${ID}`,
      `GET /api/workspaces/${ID}/files`,
      `GET /api/workspaces/${ID}/files/content`,
      `GET /api/workspaces/${ID}/files/transfer`,
      `GET /api/workspaces/${ID}/schedule`,
      `PATCH /api/drives/${ID}`,
      `PATCH /api/mcp-servers/${ID}`,
      `PATCH /api/workspaces/${ID}`,
      `PATCH /api/workspaces/${ID}/schedule`,
      "POST /api/connections",
      "POST /api/drive-connections",
      "POST /api/drives",
      "POST /api/mcp-servers",
      "POST /api/workspace-graph/edges",
      "POST /api/workspaces",
      `POST /api/workspaces/${ID}/api-key`,
      `POST /api/workspaces/${ID}/chat`,
      `POST /api/workspaces/${ID}/conversations`,
      `POST /api/workspaces/${ID}/conversations/${ID}/stop`,
      `POST /api/workspaces/${ID}/mcp-config`,
      `PUT /api/drives/${ID}/files/transfer`,
      `PUT /api/mcp-servers/${ID}/files/transfer`,
      `PUT /api/workspaces/${ID}/files/transfer`,
      `PUT /api/workspaces/${ID}/schedule`,
    ]);
  });

  it("forwards VS Code's token endpoint, and only as a POST", () => {
    const token = gatewayMatchers().find((m) => m.name === "connectToken")!;
    const admits = METHODS.flatMap((method) =>
      PATHS.filter((pathname) => token.method === method && token.pattern.test(pathname)).map((p) => `${method} ${p}`),
    );
    expect(admits).toEqual(["POST /api/connect/token"]);
  });

  it("strips and re-sets the forwarding headers on every proxied route", () => {
    const source = fs.readFileSync(CADDYFILE, "utf-8");
    // Each upstream snippet must inherit the hygiene: one that omits it trusts a client-supplied
    // CF-Connecting-IP, letting a caller pick their brute-force bucket and forge the audit-trail address.
    const proxies = source.match(/reverse_proxy\s+\S+\s*\{[\s\S]*?\n\t\}/g) ?? [];
    expect(proxies.length).toBeGreaterThanOrEqual(3);
    for (const proxy of proxies) expect(proxy).toContain("import forwardedHeaders");
    expect(source).toMatch(/\(forwardedHeaders\)\s*\{[\s\S]*?header_up CF-Connecting-IP \{remote_host\}/);
  });
});
