// Which drive tools a workspace gets: drive_terminal alone, once a drive is connected. The tool reads each
// drive's access per call, since a drive can be switched mid-conversation.
import { getDrivesForWorkspace } from "@/lib/drives/store";
import type { IDriveSandbox } from "../infra/docker/driveSandbox";
import { DriveTerminalTool } from "./tools/driveTerminal";

export function driveToolset(workspaceId: string, workspaceDir: string, sandbox: IDriveSandbox): DriveTerminalTool[] {
  if (!getDrivesForWorkspace(workspaceId).length) return [];
  return [new DriveTerminalTool(workspaceId, workspaceDir, sandbox)];
}
