// The MCP server routes over a real folder: what the page creates, reads, edits and deletes is what is on disk.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-servers-test-"));
const REGISTRY = path.join(ROOT, ".mcp-servers.json");
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let collection: typeof import("./route");
let member: typeof import("./[id]/route");
let files: typeof import("./[id]/files/route");
let content: typeof import("./[id]/files/content/route");

// The store reads WORKSPACES_ROOT when it loads, so each test starts from an empty root and fresh modules.
beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  vi.resetModules();
  [collection, member, files, content] = await Promise.all([
    import("./route"),
    import("./[id]/route"),
    import("./[id]/files/route"),
    import("./[id]/files/content/route"),
  ]);
});

const request = (query = "", method = "GET", body?: unknown) =>
  new NextRequest(`http://x/api/mcp-servers${query}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const at = (id: string) => ({ params: Promise.resolve({ id }) });

const list = async () => (await collection.GET(request())).json();
const create = (name: unknown) => collection.POST(request("", "POST", { name }));
const created = async (name: string): Promise<{ id: string; name: string }> => (await create(name)).json();
const read = (id: string) => member.GET(request(), at(id));
const patch = (id: string, body: unknown) => member.PATCH(request("", "PATCH", body), at(id));
const remove = (id: string) => member.DELETE(request("", "DELETE"), at(id));
const fileOf = (id: string, name: string) => path.join(ROOT, ".mcp-servers", id, name);
const open = async (id: string, name: string) =>
  (await (await content.GET(request(`?path=${encodeURIComponent(name)}`), at(id))).json()) as { content: string };

describe("creating an MCP server", () => {
  it("creates its three files, with no instructions and no tools", async () => {
    const res = await create("  crm ");
    expect(res.status).toBe(201);
    const { id, name } = await res.json();
    expect(name).toBe("crm");

    const { tree } = await (await files.GET(request(), at(id))).json();
    expect(tree.map((node: { path: string }) => node.path).sort()).toEqual(["mcp-server.json", "run.ts", "tools.json"]);
    expect(JSON.parse((await open(id, "mcp-server.json")).content)).toEqual({ instructions: "" });
    expect(JSON.parse((await open(id, "tools.json")).content)).toEqual({ tools: [] });
    const run = (await open(id, "run.ts")).content;
    expect(run).toContain("export const tools = {};");
    for (const file of ["mcp-server.json", "tools.json", "run.ts"]) expect(run).toContain(`// ${file}: `);
    expect(await list()).toMatchObject([{ id, name: "crm" }]);
  });

  it("refuses a name already used, whatever its case, and leaves nothing behind", async () => {
    await create("crm");
    const res = await create("CRM");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "MCP_SERVER_NAME_CONFLICT" });
    expect(await list()).toHaveLength(1);
    expect(fs.readdirSync(path.join(ROOT, ".mcp-servers"))).toHaveLength(1);
  });

  it("refuses a name that could not be a folder", async () => {
    for (const name of ["a/b", "a\\b", "..", ".crm", "a:b", "CON", "a\nb", "a".repeat(101)]) {
      const res = await create(name);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "MCP_SERVER_NAME_INVALID" });
    }
    for (const name of ["", "  ", 12, undefined]) expect((await create(name)).status).toBe(400);
  });

  it("never overwrites a registry it cannot read", async () => {
    fs.writeFileSync(REGISTRY, "{ broken");
    expect((await collection.GET(request())).status).toBe(500);
    expect((await create("crm")).status).toBe(500);
    expect(fs.readFileSync(REGISTRY, "utf-8")).toBe("{ broken");
  });
});

describe("editing an MCP server", () => {
  it("renames it without touching its files, and refuses another server's name", async () => {
    const { id } = await created("crm");
    await create("erp");
    expect(await (await patch(id, { name: " sales " })).json()).toMatchObject({ ok: true, applied: { name: "sales" } });
    expect((await patch(id, { name: "SALES" })).status).toBe(200);
    expect((await patch(id, { name: "Erp" })).status).toBe(409);
    expect(await (await read(id)).json()).toMatchObject({ name: "SALES", instructions: "" });
  });

  it("writes the instructions to mcp-server.json and keeps the file's other fields", async () => {
    const { id } = await created("crm");
    fs.writeFileSync(fileOf(id, "mcp-server.json"), JSON.stringify({ instructions: "old", note: 1 }));
    expect((await patch(id, { instructions: ' Use "crm" first.\n' })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(fileOf(id, "mcp-server.json"), "utf-8"))).toEqual({
      instructions: 'Use "crm" first.',
      note: 1,
    });
    expect(await (await read(id)).json()).toMatchObject({ instructions: 'Use "crm" first.' });
  });

  it("still opens a server whose mcp-server.json is broken, and refuses to write over it", async () => {
    const { id } = await created("crm");
    for (const broken of ["{ nope", "[]", '{"instructions": 3}']) {
      fs.writeFileSync(fileOf(id, "mcp-server.json"), broken);
      expect(await (await read(id)).json()).toMatchObject({ name: "crm", instructions: null });
    }
    fs.writeFileSync(fileOf(id, "mcp-server.json"), "{ nope");
    expect((await patch(id, { instructions: "x" })).status).toBe(409);
    expect(fs.readFileSync(fileOf(id, "mcp-server.json"), "utf-8")).toBe("{ nope");
  });

  it("refuses too long, wrongly typed, unknown, missing or several fields", async () => {
    const { id } = await created("crm");
    const refused = [
      { instructions: "a".repeat(4_001) },
      { instructions: 1 },
      { nope: 1 },
      {},
      { name: "a", instructions: "b" },
    ];
    for (const body of refused) expect((await patch(id, body)).status).toBe(400);
    expect(await (await read(id)).json()).toMatchObject({ name: "crm", instructions: "" });
  });
});

describe("the tools of an MCP server", () => {
  it("lists what tools.json declares, in its order", async () => {
    const { id } = await created("crm");
    expect(await (await read(id)).json()).toMatchObject({ tools: [] });
    const tools = [{ name: "send", description: "Sends.", inputSchema: { type: "object" } }, { name: "find" }];
    fs.writeFileSync(fileOf(id, "tools.json"), JSON.stringify({ tools }));
    expect((await (await read(id)).json()).tools).toEqual([
      { name: "send", description: "Sends." },
      { name: "find", description: "" },
    ]);
  });

  it("answers null for a tools.json it cannot read, without hiding the instructions", async () => {
    const { id } = await created("crm");
    for (const broken of ["{ nope", "[]", "{}", '{"tools": {}}', '{"tools": [null]}', '{"tools": [{"title": "x"}]}']) {
      fs.writeFileSync(fileOf(id, "tools.json"), broken);
      expect(await (await read(id)).json()).toMatchObject({ tools: null, instructions: "" });
    }
  });
});

describe("deleting an MCP server", () => {
  it("removes its files and leaves the others", async () => {
    const { id } = await created("crm");
    const other = await created("erp");
    expect(await (await remove(id)).json()).toEqual({ ok: true, deleted: true });
    expect(fs.existsSync(path.join(ROOT, ".mcp-servers", id))).toBe(false);
    expect(fs.existsSync(fileOf(other.id, "run.ts"))).toBe(true);
    expect(await list()).toMatchObject([{ id: other.id }]);
  });
});

it("answers 404 for an unknown server, and 400 for a path outside its folder", async () => {
  const { id } = await created("crm");
  const missing = [
    read("nope"),
    patch("nope", { name: "x" }),
    remove("nope"),
    files.GET(request(), at("nope")),
    content.GET(request("?path=run.ts"), at("nope")),
  ];
  for (const res of await Promise.all(missing)) expect(res.status).toBe(404);
  expect((await content.GET(request("?path=../../.mcp-servers.json"), at(id))).status).toBe(400);
});
