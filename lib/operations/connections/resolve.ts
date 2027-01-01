// One entry point over every connection graph, for a caller that holds two ids and no canvas. What a
// pair makes and which pairs are refused is decided here, so a client relays instead of restating.
import { AppError, requireNonEmptyString } from "@/lib/errors/appError";
import { connectionKind } from "@/lib/connections/ids";
import { getDrive } from "@/lib/drives/store";
import { getStore } from "@/lib/infra/services";
import { connectDriveToWorkspace, disconnectDriveFromWorkspace } from "@/lib/operations/drives/connect";
import { connectWorkspaces, disconnectWorkspaces } from "@/lib/operations/graph/connect";
import { getMcpServer } from "@/lib/mcpServers/store";
import { connectMcpServerToWorkspace, disconnectMcpServerFromWorkspace } from "@/lib/operations/mcpServers/connect";

export interface ConnectInput {
  from?: unknown;
  to?: unknown;
}

/** One end of a connection: the id the next request takes, and the name a reader recognises. */
export interface ConnectionEnd {
  id: string;
  name: string;
}

/** What was made, its ends under the role each plays — an agent call is directed, the two links are not. */
export type Connection =
  | { kind: "link"; id: string; drive: ConnectionEnd; workspace: ConnectionEnd }
  | { kind: "call"; id: string; caller: ConnectionEnd; callee: ConnectionEnd }
  | { kind: "mcp"; id: string; mcpServer: ConnectionEnd; workspace: ConnectionEnd };

/** The lookups and the writes, so a test asserts which graph a pair reached without any store. */
export interface ConnectionDeps {
  workspaceName(id: string): string | undefined;
  driveName(id: string): string | undefined;
  mcpServerName(id: string): string | undefined;
  linkDrive: typeof connectDriveToWorkspace;
  unlinkDrive: typeof disconnectDriveFromWorkspace;
  connectCall: typeof connectWorkspaces;
  disconnectCall: typeof disconnectWorkspaces;
  linkMcpServer: typeof connectMcpServerToWorkspace;
  unlinkMcpServer: typeof disconnectMcpServerFromWorkspace;
}

function defaultDeps(): ConnectionDeps {
  return {
    workspaceName: (id) => getStore().getWorkspace(id)?.name,
    driveName: (id) => getDrive(id)?.name,
    mcpServerName: (id) => getMcpServer(id)?.name,
    linkDrive: connectDriveToWorkspace,
    unlinkDrive: disconnectDriveFromWorkspace,
    connectCall: connectWorkspaces,
    disconnectCall: disconnectWorkspaces,
    linkMcpServer: connectMcpServerToWorkspace,
    unlinkMcpServer: disconnectMcpServerFromWorkspace,
  };
}

type EndKind = "workspace" | "drive" | "mcpServer";

/** A typo and a real id read alike in a request body, so an id no registry holds is named. */
function endOf(id: string, field: "from" | "to", deps: ConnectionDeps): ConnectionEnd & { is: EndKind } {
  const workspace = deps.workspaceName(id);
  if (workspace !== undefined) return { is: "workspace", id, name: workspace };
  const drive = deps.driveName(id);
  if (drive !== undefined) return { is: "drive", id, name: drive };
  const mcpServer = deps.mcpServerName(id);
  if (mcpServer !== undefined) return { is: "mcpServer", id, name: mcpServer };
  throw new AppError("NOT_FOUND", `no workspace, drive or MCP server has the id ${id}`, { field });
}

// A drive or an MCP server with a workspace (either order) makes a link; two workspaces make the first call
// the second. Idempotent: a connected pair returns its connection.
export function connect(input: ConnectInput, deps: ConnectionDeps = defaultDeps()): Connection {
  const from = requireNonEmptyString(input.from, "from");
  const to = requireNonEmptyString(input.to, "to");
  if (from === to) {
    throw new AppError("INVALID_REQUEST", "a connection joins two different things; both ids are the same", {
      field: "to",
    });
  }
  const [first, second] = [endOf(from, "from", deps), endOf(to, "to", deps)];
  const end = ({ id, name }: ConnectionEnd): ConnectionEnd => ({ id, name });

  if (first.is === "drive" && second.is === "drive") {
    throw new AppError("INVALID_REQUEST", "two drives cannot be connected — a link joins a drive to a workspace", {
      field: "to",
    });
  }
  if (first.is !== "workspace" && second.is !== "workspace") {
    throw new AppError("INVALID_REQUEST", "an MCP server can only be connected to a workspace", { field: "to" });
  }
  if (first.is === "workspace" && second.is === "workspace") {
    const edge = deps.connectCall({ source: from, target: to });
    return { kind: "call", id: edge.id, caller: end(first), callee: end(second) };
  }
  const [other, workspace] = first.is === "workspace" ? [second, first] : [first, second];
  if (other.is === "mcpServer") {
    const link = deps.linkMcpServer({ mcpServerId: other.id, workspaceId: workspace.id });
    return { kind: "mcp", id: link.id, mcpServer: end(other), workspace: end(workspace) };
  }
  const link = deps.linkDrive({ driveId: other.id, workspaceId: workspace.id });
  return { kind: "link", id: link.id, drive: end(other), workspace: end(workspace) };
}

// Remove one connection of any kind; the id says which graph holds it. `deleted: false` means
// nothing is connected under that id now, which every graph answers for an id already removed.
export function disconnect(connectionIdValue: unknown, deps: ConnectionDeps = defaultDeps()): { deleted: boolean } {
  const connectionId = requireNonEmptyString(connectionIdValue, "connectionId");
  const kind = connectionKind(connectionId);
  if (kind === "link") return deps.unlinkDrive({ connectionId });
  if (kind === "call") return deps.disconnectCall({ connectionId });
  if (kind === "mcp") return deps.unlinkMcpServer({ connectionId });
  throw new AppError(
    "INVALID_REQUEST",
    `${connectionId} is not a connection id — a drive link starts with link_, an agent call with call_ and an MCP server link with mcp_; the id of a workspace, drive or MCP server is not one`,
    { field: "connectionId" },
  );
}
