// An MCP server's internet settings and secrets over the real registry, policy file and vault.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { initWorkspaceSecretVault } from "@/lib/infra/security/workspaceSecretVaultInit";

const audited = vi.hoisted(() => vi.fn());
vi.mock("@/lib/infra/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/infra/logger")>()),
  createAuditLogger: () => ({ info: audited, warn: audited, error: audited }),
}));

const VAULT = path.join(process.env.PAODO_WORKSPACE_SECRET_VAULT_ROOT!, "vault.json");
const POLICY = path.join(process.env.PAODO_PROXY_CA_ROOT!, "internet-access.json");

let access: typeof import("./access");
let manage: typeof import("./manage");
let route: typeof import("@/app/api/mcp-servers/[id]/internet-access/route");
let secrets: typeof import("@/app/api/mcp-servers/[id]/env-vars/route");
let id: string;

beforeAll(async () => {
  const { WORKSPACE_SECRET_VAULT_FILE } = await import("@/lib/infra/security/workspaceSecretVaultFormat");
  initWorkspaceSecretVault({
    vaultFile: WORKSPACE_SECRET_VAULT_FILE,
    privateKeyFile: process.env.PAODO_WORKSPACE_SECRET_KEY_FILE!,
  });
  delete (global as { _workspaceSecretVaultState?: unknown })._workspaceSecretVaultState;
  vi.resetModules();
  access = await import("./access");
  manage = await import("./manage");
  route = await import("@/app/api/mcp-servers/[id]/internet-access/route");
  secrets = await import("@/app/api/mcp-servers/[id]/env-vars/route");
});

let n = 0;
beforeEach(() => {
  id = manage.createMcpServer({ name: `crm ${++n}` }).id;
});

const policy = () => JSON.parse(fs.readFileSync(POLICY, "utf-8"))[`mcp_${id}`];
const at = () => ({ params: Promise.resolve({ id }) });
const send = (method: string, body?: unknown) =>
  new NextRequest("http://x", { method, body: body === undefined ? undefined : JSON.stringify(body) });
const patch = (body: unknown) => route.PATCH(send("PATCH", body), at());
const SECRET = { name: "API_KEY", value: "sk-real-value", domains: ["api.x.com"] };

describe("internet access", () => {
  it("is off for a new server", async () => {
    const res = await route.GET(send("GET"), at());
    expect(await res.json()).toEqual({ enabled: false, domainRestriction: false, allowedDomains: [] });
  });

  it("reaches the registry and the proxy's policy together", async () => {
    const res = await patch({ enabled: true, domainRestriction: true, allowedDomains: ["https://API.x.com/v1"] });
    expect(await res.json()).toMatchObject({
      applied: { internetAccess: true, domainRestriction: true, allowedDomains: ["api.x.com"] },
    });
    expect(policy()).toEqual(["api.x.com"]);
    await patch({ domainRestriction: false });
    expect(policy()).toBe(true);
    await patch({ enabled: false });
    expect(policy()).toBeUndefined();
    expect(access.readMcpServerAccess(id)).toMatchObject({ enabled: false, allowedDomains: ["api.x.com"] });
  });

  it("audits a change, and nothing when it is refused", async () => {
    audited.mockClear();
    await patch({ enabled: "yes" });
    expect(audited).not.toHaveBeenCalled();
    await patch({ enabled: true, domainRestriction: true, allowedDomains: ["api.x.com"] });
    expect(audited).toHaveBeenCalledExactlyOnceWith(
      {
        event: "mcp_server_access_changed",
        mcpServerId: id,
        internetAccess: true,
        domainAllowlist: { restricted: true, domains: ["api.x.com"] },
      },
      expect.any(String),
    );
  });

  it("is set through the server's own fields too, and read back there", async () => {
    const applied = { internetAccess: true, domainRestriction: true, allowedDomains: ["api.x.com"] };
    expect(await manage.updateMcpServer(id, applied)).toEqual({ ok: true, mcpServerId: id, applied });
    expect(policy()).toEqual(["api.x.com"]);
    expect(await manage.readMcpServer(id)).toMatchObject(applied);
    await expect(manage.updateMcpServer(id, { internetAccess: false, allowedDomains: ["*"] })).rejects.toThrow();
    expect(policy()).toEqual(["api.x.com"]);
  });

  it("changes nothing when one value is refused", async () => {
    expect((await patch({ enabled: true, allowedDomains: ["*.x.com"] })).status).toBe(400);
    expect((await patch({ enabled: "yes" })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect(access.readMcpServerAccess(id).enabled).toBe(false);
  });

  it("is what a restart rebuilds the policy from", async () => {
    await patch({ enabled: true, domainRestriction: true, allowedDomains: ["api.x.com"] });
    expect(access.mcpServerAccessRecords()).toContainEqual({
      id: `mcp_${id}`,
      internetAccess: true,
      domainAllowlist: { restricted: true, domains: ["api.x.com"] },
    });
  });
});

describe("secrets", () => {
  it("are listed without their value, and sealed on disk", async () => {
    const res = await secrets.POST(send("POST", SECRET), at());
    expect(await res.json()).toMatchObject({ name: "API_KEY", domains: ["api.x.com"], blockedBy: "internetAccess" });
    await patch({ enabled: true });
    const listed = await (await secrets.GET(send("GET"), at())).json();
    expect(listed).toEqual([{ name: "API_KEY", domains: ["api.x.com"], createdAt: expect.any(String) }]);
    const dir = path.dirname(VAULT);
    for (const file of fs.readdirSync(dir)) {
      expect(fs.readFileSync(path.join(dir, file), "utf-8")).not.toContain(SECRET.value);
    }
  });

  it("show their names and domains on the server, never a value", async () => {
    access.storeMcpServerSecret(id, SECRET);
    const details = await manage.readMcpServer(id);
    expect(details.secrets).toEqual([{ name: "API_KEY", domains: ["api.x.com"], blockedBy: "internetAccess" }]);
    expect(JSON.stringify(details)).not.toContain(SECRET.value);
  });

  it("follow the workspaces' rules, and need a server", async () => {
    for (const bad of [
      { ...SECRET, name: "HTTPS_PROXY" },
      { ...SECRET, domains: [] },
      { ...SECRET, value: " " },
    ]) {
      expect((await secrets.POST(send("POST", bad), at())).status).toBe(400);
    }
    expect(() => access.storeMcpServerSecret("nope", SECRET)).toThrow(/not found/);
    expect(access.deleteMcpServerSecret(id, "NONE")).toBe(false);
  });

  it("name no workspace when a reserved name is refused", async () => {
    const res = await secrets.POST(send("POST", { ...SECRET, name: "HTTP_PROXY" }), at());
    expect(await res.json()).toMatchObject({
      code: "WORKSPACE_UPDATE_INVALID",
      error: "HTTP_PROXY is reserved by PAODO — choose another name",
    });
  });

  it("go with the server, and so does its policy", async () => {
    const { listSecretMeta } = await import("@/lib/infra/security/workspaceSecretStore");
    access.storeMcpServerSecret(id, SECRET);
    await patch({ enabled: true });
    await manage.deleteMcpServer(id, { remove: async () => {} });
    expect(listSecretMeta(`mcp_${id}`)).toEqual([]);
    expect(policy()).toBeUndefined();
  });
});
