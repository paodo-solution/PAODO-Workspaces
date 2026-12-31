// What the agent reads back from mcp_terminal. The script's own rules are pinned in runScript.test.ts.
import { describe, expect, it, vi } from "vitest";
import { classifyToolStatus } from "@/lib/agent/toolUtils";
import type { TerminalOutcome, TerminalResult } from "@/lib/infra/docker/mcpTerminalSandbox";
import { formatMcpTerminalResult, McpTerminalTool } from "./mcpTerminal";

function result(outcome: TerminalOutcome, code: number | null = null, out = "", err = ""): TerminalResult {
  const [stdout, stderr] = [Buffer.from(out), Buffer.from(err)];
  return { outcome, code, stdout, stdoutBytes: stdout.length, stderr, stderrBytes: stderr.length };
}

describe("formatMcpTerminalResult", () => {
  it("gives a script's output as it is", () => {
    expect(formatMcpTerminalResult(result("exited", 0, '{"days":364}\n'))).toBe('{"days":364}');
    expect(formatMcpTerminalResult(result("exited", 0))).toBe("Script succeeded with no output.");
  });

  it("keeps a failed call's message beside the output of a script that went on", () => {
    const text = formatMcpTerminalResult(result("exited", 0, "29 done", "Error: No such customer."));
    expect(text).toBe("29 done\n[stderr]: Error: No such customer.");
    expect(classifyToolStatus(text)).toBe("ok");
  });

  it.each([
    [result("exited", 1, "partial"), /exited with code 1\.\npartial/],
    [result("exited", 137), /out of memory/],
    [result("timed_out", 124, "partial"), /after 300s.*part of their work\.\npartial/],
    [result("failed"), /ended before the script did/],
    [result("disk_full"), /disk full/],
    [result("busy"), /no place freed up in 2 minutes/],
    [result("not_started"), /could not start/],
    [result("script_too_long"), /did not run.*\/workspace/],
  ])("leads with why a script failed %#", (failed, expected) => {
    const text = formatMcpTerminalResult(failed);
    expect(text).toMatch(expected);
    expect(classifyToolStatus(text)).toBe("error");
  });

  it("says the output is cut, with its full size when the script ran to its end", () => {
    const cut = (outcome: TerminalOutcome, stdoutBytes: number) =>
      formatMcpTerminalResult({ ...result(outcome, 0, "a".repeat(30_000)), stdoutBytes });
    expect(cut("exited", 5 * 1024 * 1024)).toContain("[output truncated: first 29.3KB of 5.0MB shown]");
    expect(cut("timed_out", 30_001)).toContain("[output truncated: first 29.3KB shown]");
  });

  it("says when the user stopped it", () => {
    expect(formatMcpTerminalResult(result("aborted", null, "begun"))).toBe("[killed] Stopped by user.\nbegun");
  });
});

it("starts no terminal for an empty command", async () => {
  const run = vi.fn();
  const tool = new McpTerminalTool("ws1", { terminal: { run }, servers: { open: vi.fn() } });
  expect(await tool.invoke({ command: "  " })).toBe("Error: command is empty");
  expect(run).not.toHaveBeenCalled();
});
