// Which drive tools a workspace gets: drive_terminal alone, once a drive is connected. The tool reads each
// drive's access per call, since a drive can be switched mid-conversation.
import { getDrivesForWorkspace } from "@/lib/drives/store";
import type { IDriveSandbox } from "../infra/docker/driveSandbox";
import { DriveTerminalTool } from "./tools/driveTerminal";

export interface DriveToolset {
  /** Shown to the model: none without a connected drive. */
  bound: DriveTerminalTool[];
  /** Callable but not shown; kept so buildTools treats every toolset alike. */
  callableOnly: DriveTerminalTool[];
}

export function driveToolset(workspaceId: string, workspaceDir: string, sandbox: IDriveSandbox): DriveToolset {
  if (!getDrivesForWorkspace(workspaceId).length) return { bound: [], callableOnly: [] };
  return { bound: [new DriveTerminalTool(workspaceId, workspaceDir, sandbox)], callableOnly: [] };
}
