// Tool labels and argument summaries shared by chat, dashboard and history projection, so every surface
// describes a call the same way. Dependency-free.

// Extend this map to support new tools without modifying dispatch logic (OCP).
const TOOL_LABELS: Record<string, string> = {
  file_read: "Reading file",
  file_write: "Writing file",
  file_edit: "Editing file",
  execute_command: "Running command",
  http_get: "Fetching page",
  todo_write: "Updating tasks",
  glob: "Searching files",
  list_directory: "Listing directory",
};

type ArgExtractor = (args: Record<string, unknown>) => string;

/** Names a drive from the id or name an agent passed; only the server can look drives up. */
export type DriveNamer = (ref: string) => string;

type SummaryExtractor = (args: Record<string, unknown>, driveName: DriveNamer) => string;

// drive_terminal's mode says which way files move; explore runs on the drive itself, reading or editing it.
const DRIVE_MODE_LABELS: Record<string, string> = { pull: "Copying from drive", push: "Copying to drive" };

// Tools whose label depends on their arguments; they take precedence over TOOL_LABELS.
const TOOL_ARG_LABELS: Record<string, ArgExtractor> = {
  drive_terminal: (a) => DRIVE_MODE_LABELS[String(a.mode)] ?? "Running on drive",
};

const TOOL_ARG_SUMMARY: Record<string, SummaryExtractor> = {
  execute_command: (a) => String(a.command ?? ""),
  drive_terminal: (a, driveName) =>
    [a.drive_name && driveName(String(a.drive_name)), a.command].filter(Boolean).map(String).join(" · "),
  file_read: (a) => String(a.file_path ?? ""),
  file_write: (a) => String(a.file_path ?? ""),
  file_edit: (a) => String(a.file_path ?? ""),
  glob: (a) => String(a.pattern ?? ""),
  list_directory: (a) => String(a.dir_path ?? "") || ".",
  http_get: (a) => String(a.url ?? ""),
  call_agent: (a) => `→ ${String(a.workspace ?? "")}${a.action ? ` · ${String(a.action)}` : ""}`,
};

export function toolLabel(name: string, args: Record<string, unknown> = {}): string {
  return TOOL_ARG_LABELS[name]?.(args) ?? TOOL_LABELS[name] ?? name.replace(/_/g, " ");
}

export function toolArgSummary(
  name: string,
  args: Record<string, unknown>,
  driveName: DriveNamer = (ref) => ref,
): string {
  return TOOL_ARG_SUMMARY[name]?.(args, driveName) ?? "";
}
