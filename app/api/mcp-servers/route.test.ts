// The MCP server routes over a real folder: what the page creates, reads, edits and deletes is what is on disk.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import tar from "tar-stream";
import { buffer } from "stream/consumers";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

// The cage that loads run.ts to list its functions; what it sees is the folder as it would be saved.
const openCage = vi.hoisted(() => vi.fn());
const removeNetwork = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/infra/docker/defaultMcpServerSandbox", () => ({
  defaultMcpServerSandbox: { open: openCage },
  defaultMcpServerNetworks: { remove: removeNetwork },
}));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-servers-test-"));
const REGISTRY = path.join(ROOT, ".mcp-servers.json");
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let collection: typeof import("./route");
let member: typeof import("./[id]/route");
let files: typeof import("./[id]/files/route");
let content: typeof import("./[id]/files/content/route");
let transfer: typeof import("./[id]/files/transfer/route");

// The store reads WORKSPACES_ROOT when it loads, so each test starts from an empty root and fresh modules.
beforeEach(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  openCage.mockReset();
  openCage.mockResolvedValue({ functions: new Set([EXAMPLE_TOOL.name]), close: async () => {} });
  vi.resetModules();
  [collection, member, files, content, transfer] = await Promise.all([
    import("./route"),
    import("./[id]/route"),
    import("./[id]/files/route"),
    import("./[id]/files/content/route"),
    import("./[id]/files/transfer/route"),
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

  it("refuses too long, wrongly typed, unknown or missing fields", async () => {
    const { id } = await created("crm");
    const refused = [
      { instructions: "a".repeat(4_001) },
      { instructions: 1 },
      { nope: 1 },
      {},
      { internetAccess: "yes" },
      { name: "a", nope: 1 },
      { name: "a", instructions: 1 },
      { name: "a", instructions: "b", internetAccess: "yes" },
    ];
    for (const body of refused) expect((await patch(id, body)).status).toBe(400);
    expect(await (await read(id)).json()).toMatchObject({ name: "crm", instructions: "" });
    expect((await (await patch(id, { secrets: "A" })).json()).error).toBe(
      "unknown field(s): secrets — accepted: name, instructions, internetAccess, domainRestriction, allowedDomains",
    );
  });

  it("saves several fields at once, and none of them when one is refused", async () => {
    const { id } = await created("crm");
    await create("erp");
    const fields = { name: "sales", instructions: "Use it.", allowedDomains: ["api.x.com"] };
    expect(await (await patch(id, fields)).json()).toEqual({ ok: true, mcpServerId: id, applied: fields });
    expect(await (await read(id)).json()).toMatchObject(fields);

    expect((await patch(id, { name: "erp", instructions: "b", allowedDomains: [] })).status).toBe(409);
    expect(await (await read(id)).json()).toMatchObject(fields);
    fs.writeFileSync(fileOf(id, "mcp-server.json"), "{ nope");
    expect((await patch(id, { name: "other", instructions: "b", allowedDomains: [] })).status).toBe(409);
    expect(await (await read(id)).json()).toMatchObject({ name: "sales", allowedDomains: ["api.x.com"] });
  });
});

describe("the tools of an MCP server", () => {
  it("lists what tools.json declares, in its order", async () => {
    const { id } = await created("crm");
    expect(await (await read(id)).json()).toMatchObject({ tools: [] });
    const tools = [
      { name: "send", title: "Send", description: "Sends.", inputSchema: { type: "object" } },
      { name: "find" },
    ];
    fs.writeFileSync(fileOf(id, "tools.json"), JSON.stringify({ tools }));
    expect((await (await read(id)).json()).tools).toEqual([
      { name: "send", title: "Send" },
      { name: "find", title: "" },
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

/** Sends files the way a push does: one tar, applied onto the server's folder. */
async function save(id: string, entries: Record<string, unknown>, dest = ".") {
  const pack = tar.pack();
  pack.entry({ name: "payload", type: "directory" });
  for (const [name, value] of Object.entries(entries)) {
    pack.entry({ name: `payload/${name}` }, typeof value === "string" ? value : JSON.stringify(value));
  }
  pack.finalize();
  const body = new Uint8Array(await buffer(pack as unknown as NodeJS.ReadableStream));
  const headers = { "Content-Type": "application/x-tar" };
  return transfer.PUT(
    new NextRequest(`http://x/api/mcp-servers/files/transfer?dest=${dest}`, { method: "PUT", body, headers }),
    at(id),
  );
}

describe("saving an MCP server's files", () => {
  const instructions = { instructions: "Dates." };
  const run = "export const tools = { days_between: () => ({ days: 1 }) };\n";
  const snapshot = (id: string) =>
    ["mcp-server.json", "run.ts", "tools.json"].map((name) => fs.readFileSync(fileOf(id, name), "utf-8"));

  it("saves a complete server, free files included", async () => {
    const { id } = await created("crm");
    const res = await save(id, {
      "mcp-server.json": instructions,
      "tools.json": { tools: [EXAMPLE_TOOL] },
      "run.ts": run,
      "lib/dates.ts": "export {};\n",
    });
    expect(res.status).toBe(200);
    expect(fs.readFileSync(fileOf(id, "run.ts"), "utf-8")).toBe(run);
    expect(fs.existsSync(fileOf(id, "lib/dates.ts"))).toBe(true);
    expect((await (await read(id)).json()).tools).toMatchObject([{ name: "days_between" }]);
  });

  it("saves nothing when a tool is incomplete, and says what to fix", async () => {
    const { id } = await created("crm");
    const before = snapshot(id);
    const { title: _title, outputSchema: _output, ...incomplete } = EXAMPLE_TOOL;
    const res = await save(id, {
      "mcp-server.json": instructions,
      "tools.json": { tools: [incomplete] },
      "run.ts": run,
      "lib/dates.ts": "export {};\n",
    });
    expect(res.status).toBe(400);
    const refusal = await res.json();
    expect(refusal).toMatchObject({
      code: "MCP_SERVER_FILES_INVALID",
      error: "Nothing was saved: 2 problems to fix",
    });
    expect(refusal.details).toEqual({
      problems: [
        { file: "tools.json", problem: 'tool "days_between": title is missing' },
        { file: "tools.json", problem: 'tool "days_between": outputSchema is missing' },
      ],
    });
    expect(snapshot(id)).toEqual(before);
    expect(fs.existsSync(fileOf(id, "lib"))).toBe(false);
    expect(fs.readdirSync(path.join(ROOT, ".mcp-servers"))).toEqual([id]);
  });

  it("saves nothing when a tool has no function in run.ts, or run.ts does not load", async () => {
    const { id } = await created("crm");
    const before = snapshot(id);
    const complete = { "mcp-server.json": instructions, "tools.json": { tools: [EXAMPLE_TOOL] }, "run.ts": run };
    const { McpServerOpenError } = await import("@/lib/infra/docker/mcpServerSandbox");

    openCage.mockResolvedValue({ functions: new Set(["other"]), close: async () => {} });
    const missing = await save(id, complete);
    expect(missing.status).toBe(400);
    expect((await missing.json()).details.problems).toEqual([
      { file: "run.ts", problem: 'tools has no function named "days_between"' },
    ]);

    openCage.mockRejectedValue(new McpServerOpenError("load_failed", "/server/run.ts:3: Unexpected token"));
    const broken = await save(id, complete);
    expect((await broken.json()).details.problems).toEqual([
      { file: "run.ts", problem: "cannot be loaded: run.ts:3: Unexpected token" },
    ]);

    openCage.mockRejectedValue(new McpServerOpenError("busy", "busy"));
    expect((await save(id, complete)).status).toBe(503);
    expect(snapshot(id)).toEqual(before);
    expect(fs.readdirSync(path.join(ROOT, ".mcp-servers"))).toEqual([id]);
  });

  it("loads the code as it would be once saved: new files over the ones already there", async () => {
    const { id } = await created("crm");
    fs.mkdirSync(fileOf(id, "lib"));
    fs.writeFileSync(fileOf(id, "lib/kept.ts"), "kept");
    let seen: string[] = [];
    openCage.mockImplementation(async (folder: string) => {
      expect(folder).not.toBe(id);
      seen = ["run.ts", "lib/kept.ts", "lib/new.ts"].map((name) => fs.readFileSync(fileOf(folder, name), "utf-8"));
      return { functions: new Set([EXAMPLE_TOOL.name]), close: async () => {} };
    });
    const files = { "mcp-server.json": instructions, "tools.json": { tools: [EXAMPLE_TOOL] }, "run.ts": run };
    expect((await save(id, { ...files, "lib/new.ts": "new" })).status).toBe(200);
    expect(seen).toEqual([run, "kept", "new"]);
  });

  it("judges the files sent together with those already there", async () => {
    const { id } = await created("crm");
    expect((await save(id, { "tools.json": { tools: [EXAMPLE_TOOL] } })).status).toBe(400);
    expect((await save(id, { "mcp-server.json": instructions })).status).toBe(200);
    expect((await save(id, { "tools.json": { tools: [EXAMPLE_TOOL] } })).status).toBe(200);
    expect((await save(id, { "mcp-server.json": { instructions: "" } })).status).toBe(400);
  });

  it("refuses a whole server pushed under a folder, and takes any other folder", async () => {
    const { id } = await created("crm");
    const files = { "mcp-server.json": instructions, "tools.json": { tools: [EXAMPLE_TOOL] }, "run.ts": run };
    const res = await save(id, files, "srv");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "MCP_SERVER_FILES_INVALID",
      error: 'Nothing was saved: srv holds a whole MCP server, whose files belong at the root. Push it to "."',
    });
    expect(fs.existsSync(fileOf(id, "srv"))).toBe(false);
    expect((await save(id, { "dates.ts": "export {};\n" }, "lib")).status).toBe(200);
    expect(fs.existsSync(fileOf(id, "lib/dates.ts"))).toBe(true);
  });

  it("refuses to empty the instructions on screen while there are tools", async () => {
    const { id } = await created("crm");
    await save(id, { "mcp-server.json": instructions, "tools.json": { tools: [EXAMPLE_TOOL] } });
    const res = await patch(id, { instructions: " " });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("An MCP server with tools needs instructions.");
    expect(await (await read(id)).json()).toMatchObject(instructions);
  });
});

describe("pulling and deleting an MCP server's files", () => {
  const removeFile = (id: string, name: string) =>
    content.DELETE(request(`?path=${encodeURIComponent(name)}`, "DELETE"), at(id));

  it("pulls every file as one tar", async () => {
    const { id } = await created("crm");
    const res = await transfer.GET(request("?path=."), at(id));
    expect(res.status).toBe(200);
    const names: string[] = [];
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      names.push(header.name.replace(/\/$/, ""));
      stream.on("end", next).resume();
    });
    const done = new Promise<void>((resolve, reject) => {
      extract.on("finish", () => resolve()).on("error", reject);
    });
    extract.end(Buffer.from(await res.arrayBuffer()));
    await done;
    expect(names.sort()).toEqual(["payload", "payload/mcp-server.json", "payload/run.ts", "payload/tools.json"]);
  });

  it("refuses to delete a file the server needs, and says so", async () => {
    const { id } = await created("crm");
    for (const name of ["mcp-server.json", "tools.json", "run.ts"]) {
      const res = await removeFile(id, name);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        `Nothing was deleted: an MCP server needs ${name}. To change it, push a new version.`,
      );
      expect(fs.existsSync(fileOf(id, name))).toBe(true);
    }
  });

  it("loads the code without the file before deleting it", async () => {
    const { id } = await created("crm");
    const complete = { "mcp-server.json": { instructions: "Dates." }, "tools.json": { tools: [EXAMPLE_TOOL] } };
    expect((await save(id, { ...complete, "lib/used.ts": "used", "lib/unused.ts": "unused" })).status).toBe(200);
    const { McpServerOpenError } = await import("@/lib/infra/docker/mcpServerSandbox");
    openCage.mockImplementation(async (folder: string) => {
      if (!fs.existsSync(fileOf(folder, "lib/used.ts"))) throw new McpServerOpenError("load_failed", "no used.ts");
      return { functions: new Set([EXAMPLE_TOOL.name]), close: async () => {} };
    });

    for (const name of ["lib/used.ts", "lib"]) {
      const refused = await removeFile(id, name);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: `Nothing was deleted: the server no longer works without ${name}. Push code that does not use it first.`,
        details: { problems: [{ file: "run.ts", problem: "cannot be loaded: no used.ts" }] },
      });
    }
    expect(await (await removeFile(id, "lib/unused.ts")).json()).toMatchObject({ removed: ["lib/unused.ts"] });
    expect(fs.readdirSync(fileOf(id, "lib"))).toEqual(["used.ts"]);
    expect(fs.readdirSync(path.join(ROOT, ".mcp-servers"))).toEqual([id]);
  });

  it("answers 404 for a file that does not exist", async () => {
    const { id } = await created("crm");
    expect((await removeFile(id, "nope.ts")).status).toBe(404);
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
    content.DELETE(request("?path=run.ts", "DELETE"), at("nope")),
    transfer.GET(request("?path=."), at("nope")),
    save("nope", {}),
  ];
  for (const res of await Promise.all(missing)) expect(res.status).toBe(404);
  expect((await content.GET(request("?path=../../.mcp-servers.json"), at(id))).status).toBe(400);
});
