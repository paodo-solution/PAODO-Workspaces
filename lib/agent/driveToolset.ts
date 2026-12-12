// Which drive tools a workspace gets, from its connected drives' access. Each tool still checks access
// per call, since a drive can be switched mid-conversation.
import { getDrivesForWorkspace, isDriveWritable } from "@/lib/drives/store";
import type { IDriveSandbox } from "../infra/docker/driveSandbox";
import { DriveTerminalTool } from "./tools/driveTerminal";
import { DriveDownloadTool } from "./tools/driveDownload";
import { DriveUploadTool } from "./tools/driveUpload";

type DriveTool = DriveTerminalTool | DriveDownloadTool | DriveUploadTool;

export interface DriveToolset {
  /** Shown to the model: none without a connected drive, drive_upload only with a writable one. */
  bound: DriveTool[];
  // Callable but not shown: drive_upload once every drive is read-only, so a call repeated from earlier
  // in the conversation is told why it is refused rather than "unknown tool".
  callableOnly: DriveTool[];
}

export function driveToolset(workspaceId: string, workspaceDir: string, sandbox: IDriveSandbox): DriveToolset {
  const drives = getDrivesForWorkspace(workspaceId);
  if (!drives.length) return { bound: [], callableOnly: [] };
  const upload = new DriveUploadTool(workspaceId, workspaceDir);
  const reading = [new DriveTerminalTool(workspaceId, sandbox), new DriveDownloadTool(workspaceId, workspaceDir)];
  return drives.some(isDriveWritable)
    ? { bound: [...reading, upload], callableOnly: [] }
    : { bound: reading, callableOnly: [upload] };
}
