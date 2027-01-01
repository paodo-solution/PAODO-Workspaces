import type { FileWriteHooks } from "@/lib/operations/files/content";
import type { TransferCheck } from "@/lib/operations/files/transfer";

// Storage hooks shared by workspace and drive file endpoints. `dir` is the only place the host layout
// appears, and nothing derived from it reaches a response.
export interface FileBackend extends FileWriteHooks {
  /** What the files belong to; it names their audit events. */
  space: "workspace" | "drive" | "mcp_server";
  dir: string;
  logContext: Record<string, unknown>;
  /** Refuses a transfer by throwing, before anything is written. */
  checkTransfer?: TransferCheck;
  /** Refuses a deletion by throwing, before anything is removed. */
  checkRemoval?: (relPath: string) => Promise<void>;
}
