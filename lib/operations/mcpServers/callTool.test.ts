// Calling a tool, with a real server folder and a fake cage: what is refused before any code runs, and what the
// agent is told when something goes wrong.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { McpServerOpenError, type OpenFailure, type ToolOutcome } from "@/lib/infra/docker/mcpServerSandbox";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-call-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let callTool: typeof import("./callTool").callTool;
let serverId: string;

beforeAll(async () => {
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  vi.resetModules();
  ({ callTool } = await import("./callTool"));
  const { createMcpServer, mcpServerDir } = await import("@/lib/mcpServers/store");
  serverId = createMcpServer("dates").id;
  const broken = { ...EXAMPLE_TOOL, name: "broken", inputSchema: { type: "nope" } };
  const slowSchema = { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } } };
  const slow = { ...EXAMPLE_TOOL, name: "slow_pattern", inputSchema: slowSchema };
  const tools = [EXAMPLE_TOOL, broken, slow, { name: "by_hand" }];
  fs.writeFileSync(path.join(mcpServerDir(serverId), "tools.json"), JSON.stringify({ tools }));
});

const run = vi.fn<(tool: string, args: unknown) => Promise<ToolOutcome>>();
const close = vi.fn(async () => {});
const open = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  open.mockImplementation(async () => ({ functions: new Set(["days_between"]), alive: true, call: run, close }));
});

const args = { from: "2026-01-01", to: "2026-12-31" };
const call = (tool = "days_between", input: unknown = args, id = serverId) =>
  callTool({ serverId: id, tool, args: input }, { open });

describe("callTool", () => {
  it("answers with the tool's result, and closes its cage", async () => {
    run.mockResolvedValue({ outcome: "result", result: { days: 364 } });
    expect(await call()).toEqual({ days: 364 });
    expect(open).toHaveBeenCalledWith(serverId, undefined);
    expect(run).toHaveBeenCalledWith("days_between", args);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("starts no cage for a call that cannot work", async () => {
    await expect(call("days_between", args, "nope")).rejects.toMatchObject({ reason: "unknown_server" });
    for (const tool of ["nope", "by_hand", "constructor"]) {
      await expect(call(tool)).rejects.toMatchObject({ reason: "unknown_tool" });
    }
    await expect(call("broken")).rejects.toMatchObject({ reason: "unavailable" });
    for (const wrong of [{}, null, "x", { from: 1, to: "2026-01-01" }]) {
      await expect(call("days_between", wrong)).rejects.toMatchObject({ reason: "invalid_arguments" });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("gives up on a pattern that would freeze the app", async () => {
    const started = Date.now();
    await expect(call("slow_pattern", { a: `${"a".repeat(50)}!` })).rejects.toMatchObject({ reason: "unavailable" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(open).not.toHaveBeenCalled();
  });

  it("tells what the arguments should be", async () => {
    await expect(call("days_between", { from: "2026-01-01" })).rejects.toThrow(
      "days_between: missing 'to'. Use days_between(from, to). Schema: cat dates/days_between.json",
    );
  });

  it("quotes a server name the shell would split", async () => {
    const { createMcpServer, mcpServerDir } = await import("@/lib/mcpServers/store");
    const { id } = createMcpServer("Ann's dates");
    fs.writeFileSync(path.join(mcpServerDir(id), "tools.json"), JSON.stringify({ tools: [EXAMPLE_TOOL] }));
    await expect(call("days_between", {}, id)).rejects.toThrow(`Schema: cat 'Ann'\\''s dates'/days_between.json`);
  });

  it("checks with the tool's current rules, even right after they changed", async () => {
    run.mockResolvedValue({ outcome: "result", result: { days: 364 } });
    const { mcpServerDir } = await import("@/lib/mcpServers/store");
    const file = path.join(mcpServerDir(serverId), "tools.json");
    const before = fs.readFileSync(file, "utf8");
    await call();
    try {
      const stricter = {
        ...EXAMPLE_TOOL,
        inputSchema: { ...EXAMPLE_TOOL.inputSchema, required: ["from", "to", "zone"] },
      };
      fs.writeFileSync(file, JSON.stringify({ tools: [stricter] }));
      await expect(call()).rejects.toThrow(/missing 'zone'/);
    } finally {
      fs.writeFileSync(file, before);
    }
    expect(await call()).toEqual({ days: 364 });
  });

  it("gives parallel calls each their own refusal", async () => {
    const wrong = [{ from: "2026-01-01" }, { to: "2026-12-31" }, { from: "2026-01-01" }];
    const refusals = await Promise.all(
      wrong.map((input) => call("days_between", input).catch((err: Error) => err.message)),
    );
    expect(refusals.map((text) => /missing '(\w+)'/.exec(String(text))?.[1])).toEqual(["to", "from", "to"]);
  });

  it("passes the tool's own error on, without where its files are", async () => {
    run.mockResolvedValue({ outcome: "error", error: "ENOENT: no such file, open '/server/data/x.json'" });
    await expect(call()).rejects.toMatchObject({
      reason: "tool_failed",
      message: "ENOENT: no such file, open 'data/x.json'",
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("refuses an answer other than the one the tool promises", async () => {
    run.mockResolvedValue({ outcome: "result", result: { days: "many" } });
    await expect(call()).rejects.toMatchObject({ reason: "invalid_answer" });
  });

  it("says the tool may have done part of its work when it did not finish", async () => {
    for (const outcome of ["interrupted", "out_of_memory"] as const) {
      run.mockResolvedValue({ outcome });
      await expect(call()).rejects.toThrow(/may have done part of its work/);
    }
    run.mockResolvedValue({ outcome: "timed_out" });
    await expect(call()).rejects.toMatchObject({ reason: "timed_out" });
  });

  it("refuses a tool without its function", async () => {
    open.mockResolvedValue({ functions: new Set(), alive: true, call: run, close });
    await expect(call()).rejects.toMatchObject({ reason: "unavailable" });
    expect(run).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each<[OpenFailure, string]>([
    ["busy", "busy"],
    ["aborted", "aborted"],
    ["not_started", "unavailable"],
    ["load_failed", "unavailable"],
    ["load_timed_out", "unavailable"],
  ])("keeps the server's code out of the message when it does not open: %s", async (reason, expected) => {
    open.mockRejectedValue(new McpServerOpenError(reason, "SyntaxError in /server/run.ts"));
    const failure = (await call().catch((err: unknown) => err)) as { reason: string; message: string };
    expect(failure.reason).toBe(expected);
    expect(failure.message).not.toMatch(/SyntaxError|\/server/);
  });
});

describe("a tool its server's settings kept from the internet", () => {
  const refused = "fetch failed (https://api.x.com): Proxy response (403) !== 200 when HTTP Tunneling";
  const failWith = async (error: string, access: object) => {
    const { saveMcpServerAccess } = await import("@/lib/mcpServers/store");
    saveMcpServerAccess(serverId, access as never);
    run.mockResolvedValue({ outcome: "error", error });
    return call().catch((err: Error) => err.message);
  };

  it("says which host was refused and what the server can reach", async () => {
    const access = { internetAccess: true, domainAllowlist: { restricted: true, domains: ["api.y.com"] } };
    expect(await failWith(refused, access)).toBe(
      `Cannot reach api.x.com: the MCP server "dates" can only access api.y.com. The tool said: ${refused}`,
    );
  });

  it.each([
    "fetch failed (https://api.y.com): Proxy response (407) !== 200 when HTTP Tunneling",
    "Command failed: curl https://api.y.com: curl: (56) CONNECT tunnel failed, response 407",
    "<urlopen error Tunnel connection failed: 407 Proxy Authentication Required>",
  ])("says to update a proxy too old for MCP servers: %s", async (error) => {
    const access = { internetAccess: true, domainAllowlist: { restricted: true, domains: ["api.y.com"] } };
    expect(await failWith(error, access)).toBe(
      `Update the credential proxy to use the internet with this MCP server. The tool said: ${error}`,
    );
  });

  it("says so when internet access is off, which is also the default", async () => {
    const offline = "fetch failed (https://api.x.com): getaddrinfo EAI_AGAIN api.x.com";
    const start = 'Cannot reach api.x.com: internet access is off for the MCP server "dates".';
    expect(await failWith(offline, { internetAccess: false })).toContain(start);
    expect(await failWith(offline, { internetAccess: undefined })).toContain(start);
  });

  it("keeps the tool's own words for any other failure", async () => {
    expect(await failWith("No such customer.", { internetAccess: false })).toBe("No such customer.");
  });
});
