// Who may call what from a script, without Docker: a fake terminal sends the commands, a fake cage answers them.
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalRun } from "@/lib/infra/docker/mcpTerminalSandbox";
import { MCP_SCRIPT_MAX_CALLS } from "@/lib/infra/limits";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-run-script-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let runMcpScript: typeof import("./runScript").runMcpScript;
let connections: typeof import("@/lib/mcpServers/connections");
let dates: string;

beforeAll(async () => {
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  vi.resetModules();
  ({ runMcpScript } = await import("./runScript"));
  connections = await import("@/lib/mcpServers/connections");
  const { createMcpServer, mcpServerDir } = await import("@/lib/mcpServers/store");
  dates = createMcpServer("Dates").id;
  const other = createMcpServer("Other").id;
  const tools = JSON.stringify({ tools: [EXAMPLE_TOOL, { ...EXAMPLE_TOOL, name: "../evil" }, { name: "by_hand" }] });
  for (const id of [dates, other]) fs.writeFileSync(path.join(mcpServerDir(id), "tools.json"), tools);
});

const sessions: { alive: boolean; close: ReturnType<typeof vi.fn> }[] = [];
const open = vi.fn();
beforeEach(() => {
  sessions.length = 0;
  open.mockReset();
  open.mockImplementation(async () => {
    const session = {
      functions: new Set([EXAMPLE_TOOL.name]),
      alive: true,
      call: async () => ({ outcome: "result", result: { days: 1 } }),
      close: vi.fn(async () => {}),
    };
    sessions.push(session);
    return session;
  });
  for (const { id } of connections.listMcpServerConnections()) connections.removeMcpServerConnection(id);
  connections.connectMcpServer({ mcpServerId: dates, workspaceId: "ws1" });
});

const NOTHING = Buffer.alloc(0);
/** Runs `play` as the script: it sends commands and sees the replies. */
async function play(script: (run: TerminalRun) => Promise<void>, workspaceId = "ws1") {
  const terminal = {
    run: async (run: TerminalRun) => {
      await script(run);
      const streams = { stdout: NOTHING, stdoutBytes: 0, stderr: NOTHING, stderrBytes: 0 };
      return { outcome: "exited" as const, code: 0, ...streams };
    },
  };
  return runMcpScript({ workspaceId, script: "" }, { terminal, servers: { open } });
}
const CALL = ["call", "Dates", EXAMPLE_TOOL.name, '{"from":"2026-01-01","to":"2026-01-02"}'];

describe("runMcpScript", () => {
  it("lists complete tools of the connected servers only", async () => {
    await play(async ({ catalog }) => expect(catalog).toEqual({ Dates: { [EXAMPLE_TOOL.name]: EXAMPLE_TOOL } }));
    await play(async ({ catalog }) => expect(catalog).toEqual({}), "ws2");
  });

  it("opens a server once for several calls, and closes it with the script", async () => {
    await play(async ({ onCommand }) => {
      const replies = await Promise.all([onCommand(CALL), onCommand(CALL), onCommand(CALL)]);
      expect(replies).toEqual(Array(3).fill({ ok: true, text: '{"days":1}' }));
      sessions[0].alive = false;
      expect(await onCommand(CALL)).toMatchObject({ ok: true });
    });
    expect(open).toHaveBeenCalledTimes(2);
    for (const session of sessions) expect(session.close).toHaveBeenCalled();
  });

  it("tries again after a server failed to open", async () => {
    open.mockRejectedValueOnce(new Error("docker is restarting"));
    await play(async ({ onCommand }) => {
      expect(await onCommand(CALL)).toEqual({ ok: false, text: "Error: PAODO could not run this command." });
      expect(await onCommand(CALL)).toMatchObject({ ok: true });
    });
  });

  it("refuses a server that is not connected, and one no longer connected", async () => {
    await play(async ({ onCommand }) => {
      expect((await onCommand(["call", "Other", ...CALL.slice(2)])).text).toMatch(/No MCP server "Other" is connected/);
      expect(await onCommand(CALL)).toMatchObject({ ok: true });
      connections.disconnectMcpServer(dates);
      expect(await onCommand(CALL)).toMatchObject({ ok: false });
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("helps with the syntax, the connected tools and where their arguments are", async () => {
    await play(async ({ onCommand }) => {
      const help = await onCommand(["--help"]);
      expect(help.ok).toBe(true);
      expect(help.text).toContain("Usage: mcp call");
      expect(help.text).toContain(`Dates\n  ${EXAMPLE_TOOL.name}(from, to): ${EXAMPLE_TOOL.title}\n`);
      expect(help.text).toContain("cat /mcp/<server>/<tool>.json");
      expect(help.text).not.toMatch(/Other|evil|by_hand/);
      for (const argv of [[], ["help"], ["-h"]]) expect(await onCommand(argv)).toEqual(help);
      connections.disconnectMcpServer(dates);
      expect((await onCommand(["--help"])).text).not.toContain("Dates");
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("counts every command against one budget: help, invalid ones and calls", async () => {
    await play(async ({ onCommand }) => {
      const spent = [["--help"], ["list"], CALL];
      for (let i = 0; i < MCP_SCRIPT_MAX_CALLS; i++) {
        expect((await onCommand(spent[i % spent.length])).text).not.toContain("at most");
      }
      const refusal = { ok: false, text: `Error: One script can make ${MCP_SCRIPT_MAX_CALLS} calls at most.` };
      for (const argv of [[], ...spent]) expect(await onCommand(argv)).toEqual(refusal);
    });
  });

  it("answers any other command with how to write one", async () => {
    await play(async ({ onCommand }) => {
      for (const argv of [["list"], ["help", "Dates"], ["call"], ["call", "Dates"], [...CALL, "more"]]) {
        expect(await onCommand(argv)).toMatchObject({ ok: false, text: expect.stringContaining("Usage: mcp call") });
      }
    });
    expect(open).not.toHaveBeenCalled();
  });
});
