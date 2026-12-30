// Human-facing descriptions of a tool call. Both the live chat stream and the server-side
// projection of stored history render through these, so a change here shows up on every surface.
import { describe, it, expect } from "vitest";
import { describeToolCall } from "./toolDisplay";

const label = (name: string, args?: Record<string, unknown>) => describeToolCall(name, args).label;
const summary = (name: string, args: Record<string, unknown>) => describeToolCall(name, args).summary;

describe("describeToolCall label", () => {
  // Known tools get friendly labels; unknown ones fall back to a humanized name.
  it("maps known tools and humanizes unknown ones", () => {
    expect(label("file_read")).toBe("Reading file");
    expect(label("call_agent")).toBe("call agent");
    expect(label("some_new_tool")).toBe("some new tool");
  });

  // explore can edit a writable drive, so its label claims neither reading nor writing.
  it("labels drive_terminal by its mode", () => {
    expect(label("drive_terminal", { mode: "explore" })).toBe("Running on drive");
    expect(label("drive_terminal", {})).toBe("Running on drive");
    expect(label("drive_terminal")).toBe("Running on drive");
    expect(label("drive_terminal", { mode: "pull" })).toBe("Pull from drive");
    expect(label("drive_terminal", { mode: "push" })).toBe("Push to drive");
  });

  // Tool names and modes are written by the model, so an inherited key must not stand in for a label.
  it("ignores keys inherited from Object.prototype", () => {
    expect(label("drive_terminal", { mode: "constructor" })).toBe("Running on drive");
    expect(describeToolCall("constructor", {})).toEqual({ label: "constructor", summary: "" });
  });
});

describe("describeToolCall summary", () => {
  it("summarizes each known tool by its most identifying argument", () => {
    expect(summary("execute_command", { command: "ls -la" })).toBe("ls -la");
    expect(summary("file_read", { file_path: "src/index.ts" })).toBe("src/index.ts");
    expect(summary("glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(summary("http_get", { url: "https://example.com" })).toBe("https://example.com");
  });

  // The model's title stands in for the command, which the terminal shows.
  it("shows execute_command's description in place of the command", () => {
    expect(describeToolCall("execute_command", { command: "ls -la", description: "List the files" })).toEqual({
      label: "Running command",
      summary: "List the files",
    });
  });

  it("falls back to the command for a call without a description", () => {
    expect(describeToolCall("execute_command", { command: "ls -la", description: "  " })).toEqual({
      label: "Running command",
      summary: "ls -la",
    });
  });

  // list_directory with no dir_path means the workspace root, which reads better as "." than "".
  it("falls back to '.' for a rootless list_directory", () => {
    expect(summary("list_directory", {})).toBe(".");
    expect(summary("list_directory", { dir_path: "lib" })).toBe("lib");
  });

  it("labels external_agent by its action and renders a call as its target and skill", () => {
    expect(label("external_agent", { action: "list" })).toBe("Listing agents");
    expect(summary("external_agent", { action: "list" })).toBe("");
    expect(label("external_agent", { action: "call" })).toBe("Calling agent");
    expect(summary("external_agent", { action: "call", workspace: "sales", skill: "summarize" })).toBe(
      "→ sales · summarize",
    );
  });

  it("renders workspace_history as display or restore, with the short snapshot and the path", () => {
    expect(describeToolCall("workspace_history", {})).toEqual({ label: "workspace_history - display", summary: "" });
    expect(summary("workspace_history", { sha: "a1b2c3d4e5f6", path: "src/app.ts", offset: 40 })).toBe(
      "a1b2c3d · src/app.ts",
    );
    expect(label("workspace_history", { sha: "a1b2c3d4e5f6", restore: true })).toBe("workspace_history - restore");
    expect(summary("workspace_history", { sha: "a1b2c3d4e5f6", restore: true })).toBe("a1b2c3d");
    // Only a real true restores, so a model's "false" string must not read as a restore.
    expect(label("workspace_history", { sha: "a1b2c3d", restore: "false" })).toBe("workspace_history - display");
  });

  it("renders apt_install as an install of the packages as written", () => {
    expect(describeToolCall("apt_install", { packages: ["ffmpeg", "imagemagick=8:6.9.11"] })).toEqual({
      label: "apt_install - install",
      summary: "ffmpeg, imagemagick=8:6.9.11",
    });
    expect(summary("apt_install", { packages: "ffmpeg" })).toBe("");
  });

  // next_step can run long, so it stays off the row.
  it("renders compact_context as its level only", () => {
    expect(describeToolCall("compact_context", { level: "medium", next_step: "Run the tests" })).toEqual({
      label: "compact_context - medium",
      summary: "",
    });
    expect(describeToolCall("compact_context", {})).toEqual({ label: "compact_context", summary: "" });
  });

  // Older conversations keep their call_agent bubbles.
  it("renders call_agent as a target, with the action only when present", () => {
    expect(summary("call_agent", { workspace: "sales" })).toBe("→ sales");
    expect(summary("call_agent", { workspace: "sales", action: "summarize" })).toBe("→ sales · summarize");
  });

  it("renders mcp_terminal as its script", () => {
    expect(label("mcp_terminal", {})).toBe("Running MCP script");
    expect(summary("mcp_terminal", { command: " ls * \n" })).toBe("ls *");
  });

  it("renders drive_terminal as its drive, then its command", () => {
    expect(summary("drive_terminal", { drive_name: "Clients", command: "tree -L 2", mode: "pull" })).toBe(
      "Clients · tree -L 2",
    );
    expect(summary("drive_terminal", { command: "tree -L 2" })).toBe("tree -L 2");
  });

  // A blank drive name would otherwise leave a dangling separator ahead of the command.
  it("drops a blank drive_name", () => {
    expect(summary("drive_terminal", { drive_name: "  ", command: "ls" })).toBe("ls");
  });

  // Agents pass a drive's id, which means nothing to a person; the server names it.
  it("names the drive with the namer it is given", () => {
    const args = { drive_name: " a808ecd5 ", command: "python3 hello.py" };
    const names: Record<string, string> = { a808ecd5: "Supplier Invoices" };
    expect(describeToolCall("drive_terminal", args, (ref) => names[ref] ?? ref).summary).toBe(
      "Supplier Invoices · python3 hello.py",
    );
    expect(summary("drive_terminal", args)).toBe("a808ecd5 · python3 hello.py");
  });

  // A model can leak its own call syntax into the name field ("invoke name="); the row says so instead.
  it("labels a name no provider allows as an invalid tool call", () => {
    expect(describeToolCall("invoke name=", { action: "list" })).toEqual({ label: "Invalid tool call", summary: "" });
    expect(describeToolCall("some_new-tool").label).toBe("some new-tool");
  });

  // An unmapped tool, or a mapped one whose argument is absent, contributes no summary line rather
  // than rendering "undefined" into a chat bubble.
  it("returns an empty summary for unknown tools and missing arguments", () => {
    expect(summary("some_new_tool", { anything: 1 })).toBe("");
    expect(summary("file_read", {})).toBe("");
    expect(summary("todo_write", { todos: [] })).toBe("");
  });
});
