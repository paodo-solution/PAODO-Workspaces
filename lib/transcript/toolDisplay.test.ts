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
    expect(label("drive_terminal", { mode: "pull" })).toBe("Copying from drive");
    expect(label("drive_terminal", { mode: "push" })).toBe("Copying to drive");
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

  // list_directory with no dir_path means the workspace root, which reads better as "." than "".
  it("falls back to '.' for a rootless list_directory", () => {
    expect(summary("list_directory", {})).toBe(".");
    expect(summary("list_directory", { dir_path: "lib" })).toBe("lib");
  });

  it("renders call_agent as a target, with the action only when present", () => {
    expect(summary("call_agent", { workspace: "sales" })).toBe("→ sales");
    expect(summary("call_agent", { workspace: "sales", action: "summarize" })).toBe("→ sales · summarize");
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

  // An unmapped tool, or a mapped one whose argument is absent, contributes no summary line rather
  // than rendering "undefined" into a chat bubble.
  it("returns an empty summary for unknown tools and missing arguments", () => {
    expect(summary("some_new_tool", { anything: 1 })).toBe("");
    expect(summary("file_read", {})).toBe("");
    expect(summary("todo_write", { todos: [] })).toBe("");
  });
});
