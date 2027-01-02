// An MCP server's way to the internet, end to end against real Docker: its network, the credential proxy, its
// allowed domains and its secrets. The API is a stub beside the proxy, so nothing leaves this machine.
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

const { ROOT, STATE, VOLUME, PROXY } = vi.hoisted(() => {
  const fs = require("fs") as typeof import("fs");
  const temp = (name: string) => fs.mkdtempSync(require("path").join(require("os").tmpdir(), name));
  const [ROOT, STATE] = [temp("mcp-egress-data-"), temp("mcp-egress-state-")];
  const VOLUME = `paodo-egress-test-${process.pid}`;
  const PROXY = `paodo-egress-proxy-${process.pid}`;
  process.env.WORKSPACES_ROOT = ROOT;
  process.env.WORKSPACES_VOLUME_NAME = VOLUME;
  process.env.CREDENTIAL_PROXY_CONTAINER = PROXY;
  process.env.PAODO_PROXY_CA_ROOT = `${STATE}/ca`;
  process.env.PAODO_WORKSPACE_SECRET_VAULT_ROOT = `${STATE}/vault`;
  process.env.PAODO_WORKSPACE_SECRET_KEY_FILE = `${STATE}/key/private.pem`;
  return { ROOT, STATE, VOLUME, PROXY };
});

const IMAGE = process.env.CONTAINER_IMAGE ?? "paodo-workspace";
const REAL_KEY = "sk-the-real-key";
const docker = (args: string[], input?: Buffer) =>
  execFileSync("docker", ["--log-level", "error", ...args], { encoding: "utf8", input: input ?? "", stdio: "pipe" });

function dockerAvailable(): boolean {
  try {
    docker(["image", "inspect", IMAGE]);
    return true;
  } catch {
    return false;
  }
}

const RUN = `
import { execSync } from "node:child_process";
export const tools = {
  get: async ({ url }: { url: string }) => {
    const res = await fetch(url, { headers: { "x-api-key": process.env.API_KEY ?? "none" } });
    return { value: await res.json() };
  },
  shell: ({ command }: { command: string }) => {
    try { return { value: execSync(command, { encoding: "utf8", stdio: "pipe" }).trim() }; }
    catch (err) { return { value: String((err as Error).message) }; }
  },
};
`;
const input = (name: string) => ({ type: "object", properties: { [name]: { type: "string" } }, required: [name] });
const tool = (name: string, field: string) => ({
  ...EXAMPLE_TOOL,
  name,
  inputSchema: input(field),
  outputSchema: { type: "object", required: ["value"] },
});

describe.skipIf(!dockerAvailable())("an MCP server's internet access, real Docker", () => {
  let id: string;
  let other: string;
  let access: typeof import("./access");
  let call: (tool: string, args: unknown, serverId?: string) => Promise<unknown>;
  let networks: typeof import("@/lib/infra/docker/defaultMcpServerSandbox").defaultMcpServerNetworks;

  beforeAll(async () => {
    const { ensureCA } = await import("@/lib/infra/proxy/proxyCA");
    const { reconcileInternetAccessPolicy } = await import("@/lib/infra/proxy/internetAccessPolicy");
    const { WORKSPACE_SECRET_VAULT_FILE } = await import("@/lib/infra/security/workspaceSecretVaultFormat");
    const { initWorkspaceSecretVault } = await import("@/lib/infra/security/workspaceSecretVaultInit");
    ensureCA(`${STATE}/ca`);
    reconcileInternetAccessPolicy([]);
    initWorkspaceSecretVault({ vaultFile: WORKSPACE_SECRET_VAULT_FILE, privateKeyFile: `${STATE}/key/private.pem` });

    const store = await import("@/lib/mcpServers/store");
    access = await import("./access");
    const { callTool } = await import("./callTool");
    const sandbox = await import("@/lib/infra/docker/defaultMcpServerSandbox");
    networks = sandbox.defaultMcpServerNetworks;
    call = (name, args, serverId = id) => callTool({ serverId, tool: name, args }, sandbox.defaultMcpServerSandbox);

    [id, other] = ["shop", "other"].map((name) => {
      const server = store.createMcpServer(name);
      const dir = store.mcpServerDir(server.id);
      fs.writeFileSync(
        path.join(dir, "tools.json"),
        JSON.stringify({ tools: [tool("get", "url"), tool("shell", "command")] }),
      );
      fs.writeFileSync(path.join(dir, "run.ts"), RUN);
      return server.id;
    });
    access.storeMcpServerSecret(id, { name: "API_KEY", value: REAL_KEY, domains: ["api.allowed.test"] });

    docker(["volume", "create", VOLUME]);
    const files = execFileSync("tar", ["cf", "-", "-C", ROOT, "."]);
    const unpack = "tar xf - -C /v && chown -R 1000:1000 /v";
    docker(
      ["run", "--rm", "-i", "--network", "none", "-u", "0", "-v", `${VOLUME}:/v`, IMAGE, "bash", "-c", unpack],
      files,
    );

    await build({
      entryPoints: [path.join(__dirname, "egress.fixture.ts")],
      outfile: `${STATE}/proxy.cjs`,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["pino-pretty"],
      alias: { "@": process.cwd() },
      logLevel: "error",
    });
    const env = Object.entries({
      PAODO_PROXY_CA_ROOT: "/state/ca",
      PAODO_WORKSPACE_SECRET_VAULT_ROOT: "/state/vault",
      PAODO_WORKSPACE_SECRET_KEY_FILE: "/state/key/private.pem",
      NODE_ENV: "production",
      REAL_KEY,
    }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    const hosts = ["api.allowed.test", "api.other.test"].flatMap((host) => ["--add-host", `${host}:127.0.0.1`]);
    docker(
      ["run", "-d", "--name", PROXY, "-u", "0", ...hosts, "-v", `${STATE}:/state:ro`, ...env, IMAGE].concat([
        "node",
        "/state/proxy.cjs",
      ]),
    );
  });

  afterAll(async () => {
    for (const serverId of [id, other]) if (serverId) await networks.remove(serverId);
    for (const args of [
      ["rm", "-f", PROXY],
      ["volume", "rm", "-f", VOLUME],
    ]) {
      try {
        docker(args);
      } catch {
        /* never made */
      }
    }
    for (const dir of [ROOT, STATE]) fs.rmSync(dir, { recursive: true, force: true });
  });

  // The proxy picks settings up from disk a moment after they are saved.
  async function set(change: Record<string, unknown>, serverId = id) {
    access.updateMcpServerAccess(serverId, change);
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  const ALLOWED = { url: "https://api.allowed.test/orders" };
  const only = (...allowedDomains: string[]) => ({ enabled: true, domainRestriction: true, allowedDomains });

  it("has no network while off, and says so", async () => {
    await expect(call("get", ALLOWED)).rejects.toThrow(/api\.allowed\.test: internet access is off for the MCP server/);
    expect(await call("shell", { command: "wc -l < /proc/net/route; echo ${API_KEY:-unset}" })).toEqual({
      value: "1\nunset",
    });
  });

  it("sends the real key to its domain, while the tool only ever sees the fake one", async () => {
    await set(only("api.allowed.test"));
    const { value } = (await call("get", ALLOWED)) as { value: { authorized: boolean; echo: string } };
    expect(value.authorized).toBe(true);
    expect(value.echo).toMatch(/^p[0-9a-f]{64}$/);
    expect(await call("shell", { command: "echo $API_KEY" })).toEqual({ value: value.echo });
    expect(JSON.stringify(await call("shell", { command: "env; cat /tmp/.proxy*" }))).not.toContain(REAL_KEY);
  });

  it("reaches it from curl and python too", async () => {
    const curl = `curl -sS -H "x-api-key: $API_KEY" ${ALLOWED.url}`;
    const python = `python3 -c 'import urllib.request as r; print(r.urlopen("${ALLOWED.url}").status)'`;
    expect(JSON.stringify(await call("shell", { command: curl }))).toContain("true");
    expect(await call("shell", { command: python })).toEqual({ value: "200" });
  });

  it("refuses any other domain, and names it", async () => {
    await set(only("api.allowed.test"));
    await expect(call("get", { url: "https://api.other.test/x" })).rejects.toThrow(
      'Cannot reach api.other.test: the MCP server "shop" can only access api.allowed.test.',
    );
    await set(only());
    await expect(call("get", ALLOWED)).rejects.toThrow(/has no allowed domains/);
  });

  it("has no way around the proxy", async () => {
    await set(only("api.allowed.test"));
    const direct = "curl -sS -m 3 --noproxy '*' http://1.1.1.1 2>&1; true";
    expect(JSON.stringify(await call("shell", { command: direct }))).toMatch(/connect|unreachable|timed out/i);
  });

  it("cannot reach the host, even from a network made before it was sealed", async () => {
    const network = `mcpnet_${id}`;
    const gateway = () =>
      docker(["network", "inspect", network, "--format", "{{range .IPAM.Config}}{{.Gateway}}{{end}}"]).trim();
    await networks.remove(id);
    docker(["network", "create", "--internal", "--label", "com.paodo.managed=mcp-server-network", network]);
    expect(gateway()).not.toBe("");
    const host = `${PROXY}-host`;
    const listen = "require('net').createServer((s) => s.end('HOST')).listen(39471, '0.0.0.0')";
    docker(["run", "-d", "--rm", "--name", host, "--network", "host", IMAGE, "node", "-e", listen]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const probe = (address: string) => `timeout 3 bash -c 'cat < /dev/tcp/${address}/39471' 2>&1; true`;
      const old = gateway();
      // Proves the probe works: the unsealed network does reach the host.
      expect(docker(["run", "--rm", "--network", network, IMAGE, "bash", "-c", probe(old)])).toContain("HOST");
      await set(only("api.allowed.test"));
      expect(JSON.stringify(await call("shell", { command: probe(old) }))).not.toContain("HOST");
      expect(await call("get", ALLOWED)).toMatchObject({ value: { authorized: true } });
    } finally {
      docker(["rm", "-f", host]);
    }
  });

  it("has an identity that opens nothing from another network", async () => {
    await set(only("api.allowed.test"));
    await set({ enabled: true }, other);
    const { value: proxyUrl } = (await call("shell", { command: "echo $HTTPS_PROXY" })) as { value: string };
    const through = { command: `curl -sS -m 5 -x '${proxyUrl}' ${ALLOWED.url} 2>&1; true` };
    expect(JSON.stringify(await call("shell", through))).toContain("authorized");
    expect(JSON.stringify(await call("shell", through, other))).toMatch(/407/);
  });

  it("does not lend its secrets to another server", async () => {
    await set({ enabled: true }, other);
    const { value } = (await call("get", ALLOWED, other)) as { value: object };
    expect(value).toEqual({ authorized: false, echo: "none" });
  });

  it("keeps its limits when the policy is rebuilt at a restart, and is blocked if it has none", async () => {
    const { reconcileInternetAccessPolicy } = await import("@/lib/infra/proxy/internetAccessPolicy");
    await set(only("api.allowed.test"));
    reconcileInternetAccessPolicy(access.mcpServerAccessRecords());
    await set({ enabled: true }, other);
    expect(await call("get", ALLOWED)).toMatchObject({ value: { authorized: true } });
    await expect(call("get", { url: "https://api.other.test/x" })).rejects.toThrow(/can only access/);
    reconcileInternetAccessPolicy([]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await expect(call("get", ALLOWED)).rejects.toThrow(/fetch failed/);
  });
});
