// What an MCP server's folder always holds. The browser needs it too, so this module imports nothing server-only.

/** Instructions for the connected agents: what the MCP protocol answers to `server/discover`. */
export const SERVER_FILE = "mcp-server.json";
/** The tools' definitions in the MCP format: what the protocol answers to `tools/list`. */
export const TOOLS_FILE = "tools.json";
/** The tools' code, one function per tool: what runs on `tools/call`. */
export const RUN_FILE = "run.ts";

export const REQUIRED_FILES = [SERVER_FILE, TOOLS_FILE, RUN_FILE] as const;

/** Instructions go into the prompt of every agent connected to the server. */
export const MAX_INSTRUCTIONS_LENGTH = 4_000;
/** So does each tool's title; its description is only read on demand. */
export const MAX_TITLE_LENGTH = 100;

// The MCP standard's characters. A first letter, digit or underscore also makes the name safe as a file name.
export const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
