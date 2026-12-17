// How chat, dashboard and history projection describe a tool call, so every surface says the same. Dependency-free:
// the server passes in what only it knows, a drive's name.
import type { DriveTerminalMode } from "@/lib/agent/tools/driveTerminal";

type Args = Record<string, unknown>;

/** Names a drive from the id or name an agent passed; only the server can look drives up. */
export type DriveNamer = (ref: string) => string;

export interface ToolDisplay {
  label: string;
  summary: string;
  /** Revealed on hover when the summary stands in for something longer, such as the command behind a title. */
  tooltip?: string;
}

// One entry per tool: supporting a new one never touches describeToolCall (OCP).
interface ToolPresenter {
  label?: string | ((args: Args) => string);
  summary?: (args: Args, driveName: DriveNamer) => string;
  tooltip?: (args: Args) => string | undefined;
}

const text = (value: unknown): string => String(value ?? "");

/** Tools whose result links to the callee's conversation; external_agent was call_agent in older conversations. */
export const CALLEE_LINK_TOOLS: ReadonlySet<string> = new Set(["external_agent", "call_agent"]);

// Typed by the tool's own modes, so a new mode without a label fails the type check.
const DRIVE_MODE_LABELS: Record<DriveTerminalMode, string> = {
  explore: "Running on drive",
  pull: "Pull from drive",
  push: "Push to drive",
};

/** "tool - action": these tools show their own name, with the action the call takes. */
const named = (tool: string, action: string): string => (action.trim() ? `${tool} - ${action.trim()}` : tool);

/** The value under an own key only: model-written strings such as "constructor" must not reach the prototype. */
function own<T>(map: Record<string, T>, key: unknown): T | undefined {
  return typeof key === "string" && Object.hasOwn(map, key) ? map[key] : undefined;
}

const TOOLS: Record<string, ToolPresenter> = {
  file_read: { label: "Reading file", summary: (a) => text(a.file_path) },
  file_write: { label: "Writing file", summary: (a) => text(a.file_path) },
  file_edit: { label: "Editing file", summary: (a) => text(a.file_path) },
  // The model's own title for the command when it wrote one (older calls have none), the command on hover.
  execute_command: {
    label: "Running command",
    summary: (a) => text(a.description).trim() || text(a.command),
    tooltip: (a) => (text(a.description).trim() ? text(a.command) : undefined),
  },
  // explore can edit a writable drive, so its label claims neither reading nor writing.
  drive_terminal: {
    label: (a) => own(DRIVE_MODE_LABELS, a.mode) ?? DRIVE_MODE_LABELS.explore,
    summary: (a, driveName) => {
      const drive = text(a.drive_name).trim();
      return [drive && driveName(drive), text(a.command).trim()].filter(Boolean).join(" · ");
    },
  },
  http_get: { label: "Fetching page", summary: (a) => text(a.url) },
  todo_write: { label: "Updating tasks" },
  glob: { label: "Searching files", summary: (a) => text(a.pattern) },
  list_directory: { label: "Listing directory", summary: (a) => text(a.dir_path) || "." },
  call_agent: { summary: (a) => `→ ${text(a.workspace)}${a.action ? ` · ${text(a.action)}` : ""}` },
  external_agent: {
    label: (a) => (a.action === "list" ? "Listing agents" : "Calling agent"),
    summary: (a) => (a.action === "list" ? "" : `→ ${text(a.workspace)}${a.skill ? ` · ${text(a.skill)}` : ""}`),
  },
  // offset only pages the output, so it stays off the row.
  workspace_history: {
    label: (a) => named("workspace_history", a.restore === true ? "restore" : "display"),
    summary: (a) => [text(a.sha).trim().slice(0, 7), text(a.path).trim()].filter(Boolean).join(" · "),
  },
  apt_install: {
    label: named("apt_install", "install"),
    summary: (a) => (Array.isArray(a.packages) ? a.packages.map(text).join(", ") : ""),
  },
  compact_context: {
    label: (a) => named("compact_context", text(a.level)),
    tooltip: (a) => text(a.next_step).trim() || undefined,
  },
};

const sameRef: DriveNamer = (ref) => ref;

// The shape providers allow for a tool name; anything else is model output that leaked into the name field.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** A call's label and one-line summary; without a namer, a drive shows as the agent passed it. */
export function describeToolCall(name: string, args: Args = {}, driveName: DriveNamer = sameRef): ToolDisplay {
  if (!TOOL_NAME.test(name)) return { label: "Invalid tool call", summary: "" };
  const tool = own(TOOLS, name);
  const label = typeof tool?.label === "function" ? tool.label(args) : tool?.label;
  const tooltip = tool?.tooltip?.(args);
  return {
    label: label ?? name.replace(/_/g, " "),
    summary: tool?.summary?.(args, driveName) ?? "",
    ...(tooltip ? { tooltip } : {}),
  };
}
