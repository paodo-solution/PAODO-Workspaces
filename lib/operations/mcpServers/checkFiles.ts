// The last check before an MCP server's files are saved: complete (lib/mcpServers/requirements.ts), then run.ts is
// loaded in its cage, the only way to know that every tool has its function.
import { randomUUID } from "crypto";
import { AppError } from "@/lib/errors/appError";
import { SERVER_MOUNT } from "@/lib/infra/docker/mcpServerLauncher";
import { isOpenError, type IMcpServerSandbox } from "@/lib/infra/docker/mcpServerSandbox";
import { removeTree } from "@/lib/infra/archive/core";
import { REQUIRED_FILES, RUN_FILE, SERVER_FILE } from "@/lib/mcpServers/layout";
import { incompleteFiles, requireCompleteFiles } from "@/lib/mcpServers/requirements";
import { mcpServerDir } from "@/lib/mcpServers/store";
import { previewRemoval, type TransferCheck, type TransferPreview } from "@/lib/operations/files/transfer";

export function checkServerFiles(sandbox: IMcpServerSandbox, serverId: string): TransferCheck {
  return async (after, folder) => {
    if (folder) await refuseMisplacedServer(after, folder);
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
          missing.map((tool) => ({
            file: RUN_FILE,
            problem: `tools has no function named ${JSON.stringify(tool)}`,
          })),
        );
      }
    } finally {
      await removeTree(dir);
    }
  };
}

// A whole server pushed under its own folder's name would be saved and never read: the files at the root still count.
async function refuseMisplacedServer(after: TransferPreview, folder: string): Promise<void> {
  if (!(await after.read(`${folder}/${SERVER_FILE}`))) return;
  throw new AppError(
    "MCP_SERVER_FILES_INVALID",
    `Nothing was saved: ${folder} holds a whole MCP server, whose files belong at the root. Push it to "."`,
    { field: "dest" },
  );
}

// The same check before a deletion: the three required files always stay, and run.ts must still load without the rest.
export function checkServerRemoval(sandbox: IMcpServerSandbox, serverId: string) {
  return async (relPath: string): Promise<void> => {
    const after = await previewRemoval(mcpServerDir(serverId), relPath);
    if ((REQUIRED_FILES as readonly string[]).includes(relPath)) {
      throw new AppError(
        "MCP_SERVER_FILES_INVALID",
        `Nothing was deleted: an MCP server needs ${relPath}. To change it, push a new version.`,
        { field: "path" },
      );
    }
    try {
      await checkServerFiles(sandbox, serverId)(after);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      const message =
        err.code === "MCP_SERVER_FILES_INVALID"
          ? `Nothing was deleted: the server no longer works without ${relPath}. Push code that does not use it first.`
          : err.message.replace("Nothing was saved", "Nothing was deleted");
      throw new AppError(err.code, message, err.details);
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
      const said = err.message.replaceAll(`${SERVER_MOUNT}/`, "");
      throw incompleteFiles([{ file: RUN_FILE, problem: `cannot be loaded: ${said}` }]);
    }
    throw new AppError(
      "SERVICE_UNAVAILABLE",
      `Nothing was saved: ${RUN_FILE} could not be checked. Try again shortly.`,
    );
  }
}
