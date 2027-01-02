// What a link in the graph gives an agent: the mcp_terminal tool and its servers' block in the system prompt.
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-wiring-test-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let mcpToolset: typeof import("./mcpToolset").mcpToolset;
let promptOf: (workspaceId: string) => string | undefined;
let dirOf: (id: string) => string;
let dates: string;

const write = (id: string, instructions: string, tools: unknown[]) => {
  fs.writeFileSync(path.join(dirOf(id), "mcp-server.json"), JSON.stringify({ instructions }));
  fs.writeFileSync(path.join(dirOf(id), "tools.json"), JSON.stringify({ tools }));
};

beforeAll(async () => {
  vi.stubEnv("WORKSPACES_ROOT", ROOT);
  vi.resetModules();
  ({ mcpToolset } = await import("./mcpToolset"));
  const { buildWorkspacePromptInputs } = await import("./promptContext");
  const { buildSystemPrompt } = await import("./systemPrompt");
  const { connectMcpServer } = await import("@/lib/mcpServers/connections");
  const store = await import("@/lib/mcpServers/store");
  dirOf = store.mcpServerDir;
  promptOf = (workspaceId) => {
    const inputs = buildWorkspacePromptInputs(workspaceId, ROOT);
    const prompt = buildSystemPrompt("ws", { supportsPromptCaching: false, anthropicCacheTtl1h: false }, inputs);
    if (inputs.mcpServersInfo) expect(JSON.stringify(prompt.content)).toContain("# Connected MCP servers");
    return inputs.mcpServersInfo;
  };
  dates = store.createMcpServer("Dates").id;
  const empty = store.createMcpServer("Empty").id;
  const other = store.createMcpServer("Other").id;
  write(dates, "Use it for dates.", [EXAMPLE_TOOL, { name: "by_hand" }]);
  write(other, "SECRET", [EXAMPLE_TOOL]);
  for (const mcpServerId of [dates, empty]) connectMcpServer({ mcpServerId, workspaceId: "linked" });
});

const sandboxes = { terminal: { run: vi.fn() }, servers: { open: vi.fn() } };

it("gives nothing without a link", () => {
  expect(mcpToolset("alone", sandboxes)).toEqual([]);
  expect(promptOf("alone")).toBeUndefined();
});

it("gives the tool, and each linked server's instructions and titles alone", () => {
  expect(mcpToolset("linked", sandboxes).map((tool) => tool.name)).toEqual(["mcp_terminal"]);
  expect(promptOf("linked")).toBe(
    "# Connected MCP servers (mcp_terminal)\n\n## Dates\nUse it for dates.\n" +
      "- days_between(from, to): Days between two dates\n\n## Empty",
  );
});

it("cuts what was written by hand past the caps, and survives a broken file", () => {
  write(dates, "i".repeat(5_000), [{ ...EXAMPLE_TOOL, title: `two\nlines ${"t".repeat(200)}` }]);
  const long = promptOf("linked")!;
  expect(long).toContain(`${"i".repeat(4_000)}…\n- days_between(from, to): two lines ttt`);
  expect(long.length).toBeLessThan(4_300);
  fs.writeFileSync(path.join(dirOf(dates), "tools.json"), "{");
  expect(promptOf("linked")).not.toContain("days_between");
});
