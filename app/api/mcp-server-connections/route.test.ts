// The link routes over real files: a link joins an existing server and an existing workspace, once.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-links-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

vi.mock("@/lib/infra/services", () => ({
  getStore: () => ({ getWorkspace: (id: string) => (id.startsWith("ws-") ? { id } : undefined) }),
}));

let route: typeof import("./route");
let servers: typeof import("@/lib/mcpServers/store");

beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  vi.resetModules();
  [route, servers] = await Promise.all([import("./route"), import("@/lib/mcpServers/store")]);
});

const request = (method: string, body?: unknown) =>
  new NextRequest("http://x/api/mcp-server-connections", { method, body: body ? JSON.stringify(body) : undefined });
const list = async () => (await route.GET(request("GET"))).json();
const connect = (body: unknown) => route.POST(request("POST", body));
const disconnect = (connectionId: unknown) => route.DELETE(request("DELETE", { connectionId }));

describe("MCP server links", () => {
  it("links one server to several workspaces, and keeps one link per pair", async () => {
    const { id: mcpServerId } = servers.createMcpServer("crm");
    const first = await (await connect({ mcpServerId, workspaceId: "ws-1", targetHandle: null })).json();
    expect(first.id).toMatch(/^mcp_/);
    expect((await connect({ mcpServerId, workspaceId: "ws-2" })).status).toBe(201);

    const moved = await (await connect({ mcpServerId, workspaceId: "ws-1", sourceHandle: "mcp-server-top" })).json();
    expect(moved.id).toBe(first.id);
    expect(await list()).toMatchObject([
      { mcpServerId, workspaceId: "ws-1", sourceHandle: "mcp-server-top" },
      { mcpServerId, workspaceId: "ws-2" },
    ]);
  });

  it("refuses an end that does not exist, or is missing", async () => {
    const { id: mcpServerId } = servers.createMcpServer("crm");
    expect((await connect({ mcpServerId: "nope", workspaceId: "ws-1" })).status).toBe(404);
    expect((await connect({ mcpServerId, workspaceId: "nope" })).status).toBe(404);
    expect((await connect({ mcpServerId })).status).toBe(400);
    expect((await connect({ mcpServerId, workspaceId: "ws-1", sourceHandle: 1 })).status).toBe(400);
    expect(await list()).toEqual([]);
  });

  it("removes one link, and says so when it is already gone", async () => {
    const { id: mcpServerId } = servers.createMcpServer("crm");
    const { id } = await (await connect({ mcpServerId, workspaceId: "ws-1" })).json();
    expect(await (await disconnect(id)).json()).toEqual({ deleted: true });
    expect(await (await disconnect(id)).json()).toEqual({ deleted: false });
    expect((await disconnect("link_1")).status).toBe(400);
  });

  it("drops a deleted server's links and keeps the others", async () => {
    const crm = servers.createMcpServer("crm");
    const erp = servers.createMcpServer("erp");
    for (const { id } of [crm, erp]) await connect({ mcpServerId: id, workspaceId: "ws-1" });
    await servers.deleteMcpServer(crm.id);
    expect(await list()).toMatchObject([{ mcpServerId: erp.id }]);
  });

  it("still deletes a server when the links cannot be read, and leaves their file as it is", async () => {
    const { id } = servers.createMcpServer("crm");
    const file = path.join(ROOT, ".mcp-server-connections.json");
    fs.writeFileSync(file, "[{");
    expect(await servers.deleteMcpServer(id)).toBe(true);
    expect(servers.listMcpServers()).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe("[{");
  });
});
