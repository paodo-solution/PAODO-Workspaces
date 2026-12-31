// The last check before an MCP server's files are saved: complete (lib/mcpServers/requirements.ts), then run.ts is
// loaded in its cage, the only way to know that every tool has its function.
import { randomUUID } from "crypto";
import { AppError } from "@/lib/errors/appError";
import { isOpenError, type IMcpServerSandbox } from "@/lib/infra/docker/mcpServerSandbox";
import { removeTree } from "@/lib/infra/archive/core";
import { RUN_FILE } from "@/lib/mcpServers/layout";
import { incompleteFiles, requireCompleteFiles } from "@/lib/mcpServers/requirements";
import { mcpServerDir } from "@/lib/mcpServers/store";
import type { TransferCheck } from "@/lib/operations/files/transfer";

export function checkServerFiles(sandbox: IMcpServerSandbox, serverId: string): TransferCheck {
  return async (after) => {
    const tools = await requireCompleteFiles(after.read);
    // Nothing to look for, and a new server should not need Docker to be edited.
    if (!tools.length) return;
    // Beside the servers' own folders, as a cage mounts one folder of that root.
    const candidate = `candidate-${randomUUID()}`;
    const dir = mcpServerDir(candidate);
    try {
      await after.copyTo(dir);
      const functions = await loadFunctions(sandbox, candidate, serverId);
      const missing = tools.filter((tool) => !functions.has(tool));
      if (missing.length) {
        throw incompleteFiles(
          missing.map((tool) => `${RUN_FILE}: tools has no function named ${JSON.stringify(tool)}`),
        );
      }
    } finally {
      await removeTree(dir);
    }
  };
}

// With the server's own secrets and internet access, as run.ts may need them to load.
async function loadFunctions(
  sandbox: IMcpServerSandbox,
  folder: string,
  serverId: string,
): Promise<ReadonlySet<string>> {
  try {
    const session = await sandbox.open(folder, undefined, serverId);
    await session.close();
    return session.functions;
  } catch (err) {
    if (!isOpenError(err)) throw err;
    if (err.reason === "load_failed" || err.reason === "load_timed_out") {
      throw incompleteFiles([`${RUN_FILE}: cannot be loaded: ${err.message}`]);
    }
    throw new AppError(
      "SERVICE_UNAVAILABLE",
      `Nothing was saved: ${RUN_FILE} could not be checked. Try again shortly.`,
    );
  }
}
