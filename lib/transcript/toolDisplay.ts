// How chat, dashboard and history projection describe a tool call, so every surface says the same. Dependency-free:
// the server passes in what only it knows, a drive's name.
import type { DriveTerminalMode } from "@/lib/agent/tools/driveTerminal";

type Args = Record<string, unknown>;

/** Names a drive from the id or name an agent passed; only the server can look drives up. */
export type DriveNamer = (ref: string) => string;

export interface ToolDisplay {
  label: string;
  summary: string;
}

// One entry per tool: supporting a new one never touches describeToolCall (OCP).
interface ToolPresenter {
  label?: string | ((args: Args) => string);
  summary?: (args: Args, driveName: DriveNamer) => string;
}

const text = (value: unknown): string => String(value ?? "");

// Typed by the tool's own modes, so a new mode without a label fails the type check.
const DRIVE_MODE_LABELS: Record<DriveTerminalMode, string> = {
  explore: "Running on drive",
  pull: "Copying from drive",
  push: "Copying to drive",
};

/** The value under an own key only: model-written strings such as "constructor" must not reach the prototype. */
function own<T>(map: Record<string, T>, key: unknown): T | undefined {
  return typeof key === "string" && Object.hasOwn(map, key) ? map[key] : undefined;
}

const TOOLS: Record<string, ToolPresenter> = {
  file_read: { label: "Reading file", summary: (a) => text(a.file_path) },
  file_write: { label: "Writing file", summary: (a) => text(a.file_path) },
  file_edit: { label: "Editing file", summary: (a) => text(a.file_path) },
  execute_command: { label: "Running command", summary: (a) => text(a.command) },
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
};

const sameRef: DriveNamer = (ref) => ref;

/** A call's label and one-line summary; without a namer, a drive shows as the agent passed it. */
export function describeToolCall(name: string, args: Args = {}, driveName: DriveNamer = sameRef): ToolDisplay {
  const tool = own(TOOLS, name);
  const label = typeof tool?.label === "function" ? tool.label(args) : tool?.label;
  return { label: label ?? name.replace(/_/g, " "), summary: tool?.summary?.(args, driveName) ?? "" };
}
