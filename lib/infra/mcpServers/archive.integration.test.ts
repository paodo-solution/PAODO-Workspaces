// Real tar, from one root to another: what is archived comes back exactly, and replaces what was there.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { verifyArchive } from "../archive/core";
import { applyMcpServersArchive } from "./apply";
import { archiveMcpServers } from "./archive";

let src: string;
let dst: string;
let out: string;

const linkOf = (id: string) => [{ id: `mcp_${id}`, mcpServerId: id, workspaceId: "ws-1" }];

function seed(root: string, id: string): void {
  fs.writeFileSync(path.join(root, ".mcp-servers.json"), JSON.stringify([{ id, name: id }]));
  fs.writeFileSync(path.join(root, ".mcp-server-connections.json"), JSON.stringify(linkOf(id)));
  const dir = path.join(root, ".mcp-servers", id);
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "run.ts"), `// ${id}\n`);
  fs.writeFileSync(path.join(dir, "lib", "helper.ts"), "export {};\n");
}
const registry = (root: string) => JSON.parse(fs.readFileSync(path.join(root, ".mcp-servers.json"), "utf-8"));
const links = (root: string) => JSON.parse(fs.readFileSync(path.join(root, ".mcp-server-connections.json"), "utf-8"));
const servers = (root: string) => fs.readdirSync(path.join(root, ".mcp-servers"));

describe("MCP servers archive (real tar)", () => {
  beforeEach(() => {
    vi.stubEnv("PAODO_DEPLOYMENT", "test-deployment");
    [src, dst, out] = ["src", "dst", "out"].map((name) =>
      fs.mkdtempSync(path.join(os.tmpdir(), `mcp-servers-${name}-`)),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of [src, dst, out]) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("brings back the registry, the links and every file, in place of the live servers", async () => {
    seed(src, "crm");
    seed(dst, "erp");
    const archive = await archiveMcpServers(out, { rootDir: src });
    expect((await verifyArchive(archive.path)).ok).toBe(true);
    await applyMcpServersArchive(archive.path, { rootDir: dst, force: true });

    expect(registry(dst)).toEqual([{ id: "crm", name: "crm" }]);
    expect(links(dst)).toEqual(linkOf("crm"));
    expect(servers(dst)).toEqual(["crm"]);
    expect(fs.readFileSync(path.join(dst, ".mcp-servers", "crm", "run.ts"), "utf-8")).toBe("// crm\n");
    expect(fs.existsSync(path.join(dst, ".mcp-servers", "crm", "lib", "helper.ts"))).toBe(true);
  });

  it("archives an instance with no MCP server, and restoring it clears the live ones", async () => {
    seed(dst, "erp");
    const archive = await archiveMcpServers(out, { rootDir: src });
    await applyMcpServersArchive(archive.path, { rootDir: dst, force: true });
    expect(registry(dst)).toEqual([]);
    expect(links(dst)).toEqual([]);
    expect(servers(dst)).toEqual([]);
  });

  it("refuses to overwrite live servers without force", async () => {
    seed(src, "crm");
    seed(dst, "erp");
    const archive = await archiveMcpServers(out, { rootDir: src });
    await expect(applyMcpServersArchive(archive.path, { rootDir: dst })).rejects.toThrow(/without force/);
    expect(servers(dst)).toEqual(["erp"]);
  });
});
