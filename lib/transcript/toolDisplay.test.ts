// Human-facing descriptions of a tool call. Both the live chat stream and the server-side
// projection of stored history render through these, so a change here shows up on every surface.
import { describe, it, expect } from "vitest";
import { toolLabel, toolArgSummary } from "./toolDisplay";

describe("toolLabel", () => {
  // Known tools get friendly labels; unknown ones fall back to a humanized name.
  it("maps known tools and humanizes unknown ones", () => {
    expect(toolLabel("file_read")).toBe("Reading file");
    expect(toolLabel("some_new_tool")).toBe("some new tool");
  });

  // explore can edit a writable drive, so its label claims neither reading nor writing.
  it("labels drive_terminal by its mode", () => {
    expect(toolLabel("drive_terminal", { mode: "explore" })).toBe("Running on drive");
    expect(toolLabel("drive_terminal", {})).toBe("Running on drive");
    expect(toolLabel("drive_terminal")).toBe("Running on drive");
    expect(toolLabel("drive_terminal", { mode: "pull" })).toBe("Copying from drive");
    expect(toolLabel("drive_terminal", { mode: "push" })).toBe("Copying to drive");
  });
});

describe("toolArgSummary", () => {
  it("summarizes each known tool by its most identifying argument", () => {
    expect(toolArgSummary("execute_command", { command: "ls -la" })).toBe("ls -la");
    expect(toolArgSummary("file_read", { file_path: "src/index.ts" })).toBe("src/index.ts");
    expect(toolArgSummary("glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(toolArgSummary("http_get", { url: "https://example.com" })).toBe("https://example.com");
  });

  // list_directory with no dir_path means the workspace root, which reads better as "." than "".
  it("falls back to '.' for a rootless list_directory", () => {
    expect(toolArgSummary("list_directory", {})).toBe(".");
    expect(toolArgSummary("list_directory", { dir_path: "lib" })).toBe("lib");
  });

  it("renders call_agent as a target, with the action only when present", () => {
    expect(toolArgSummary("call_agent", { workspace: "sales" })).toBe("→ sales");
    expect(toolArgSummary("call_agent", { workspace: "sales", action: "summarize" })).toBe("→ sales · summarize");
  });

  it("renders drive_terminal as its drive, then its command", () => {
    expect(toolArgSummary("drive_terminal", { drive_name: "Clients", command: "tree -L 2", mode: "pull" })).toBe(
      "Clients · tree -L 2",
    );
    expect(toolArgSummary("drive_terminal", { command: "tree -L 2" })).toBe("tree -L 2");
  });

  // Agents pass a drive's id, which means nothing to a person; the server names it.
  it("names the drive with the namer it is given", () => {
    const args = { drive_name: "a808ecd5", command: "python3 hello.py" };
    const names: Record<string, string> = { a808ecd5: "Supplier Invoices" };
    expect(toolArgSummary("drive_terminal", args, (ref) => names[ref] ?? ref)).toBe(
      "Supplier Invoices · python3 hello.py",
    );
    expect(toolArgSummary("drive_terminal", args)).toBe("a808ecd5 · python3 hello.py");
  });

  // An unmapped tool, or a mapped one whose argument is absent, contributes no summary line rather
  // than rendering "undefined" into a chat bubble.
  it("returns an empty summary for unknown tools and missing arguments", () => {
    expect(toolArgSummary("some_new_tool", { anything: 1 })).toBe("");
    expect(toolArgSummary("file_read", {})).toBe("");
  });
});
