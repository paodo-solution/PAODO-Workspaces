// Every HTTP call the graph editor makes. URLs, payload shapes and failure messages live here, so
// the state hooks above compose named operations instead of carrying fetch plumbing.
import type { CellPosition, GraphEdge, NodePosition } from "@/lib/agent/graph";
import { readApiError } from "@/lib/client/apiError";
import type { ResourceKind } from "./types";

export interface WorkspaceItem {
  id: string;
  name: string;
  description?: string;
}

export interface DriveItem {
  id: string;
  name: string;
  description?: string;
  writable?: boolean;
}

export interface McpServerItem {
  id: string;
  name: string;
}

/** A drive or an MCP server linked to a workspace. */
export interface ResourceLink {
  id: string;
  kind: ResourceKind;
  resourceId: string;
  workspaceId: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

/** Handles are re-derived on load, but graphs saved before that was true may still carry them. */
export interface StoredGraphEdge extends GraphEdge {
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface StoredGraph {
  edges: StoredGraphEdge[];
  positions: Record<string, NodePosition>;
}

export interface GraphDocumentPayload {
  workspaces: WorkspaceItem[];
  graph: StoredGraph;
  drives: DriveItem[];
  mcpServers: McpServerItem[];
  links: ResourceLink[];
}

// Each kind of link has its own route, which names the resource by its own field.
const LINK_API: Record<ResourceKind, { url: string; idField: string; saveError: string }> = {
  drive: { url: "/api/drive-connections", idField: "driveId", saveError: "Failed to save drive links" },
  "mcp-server": {
    url: "/api/mcp-server-connections",
    idField: "mcpServerId",
    saveError: "Failed to save MCP server links",
  },
};

type LinkRow = Record<string, string> & Pick<ResourceLink, "id" | "workspaceId">;

const toLink = (kind: ResourceKind, row: LinkRow): ResourceLink => ({
  id: row.id,
  kind,
  resourceId: row[LINK_API[kind].idField],
  workspaceId: row.workspaceId,
  sourceHandle: row.sourceHandle,
  targetHandle: row.targetHandle,
});

const JSON_HEADERS = { "Content-Type": "application/json" };

const jsonBody = (method: string, body: unknown): RequestInit => ({
  method,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

/** Fails with the server's own message when it sends one; `fallback` covers a non-JSON response. */
async function send(url: string, init: RequestInit, fallback: string): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error((await readApiError(response, fallback)).error);
  return response;
}

/** Resources and their links are optional context: the graph still renders without them. */
const optional = <T>(url: string, empty: T): Promise<T> =>
  fetch(url).then((response) => (response.ok ? (response.json() as Promise<T>) : empty));

const fetchLinks = async (kind: ResourceKind): Promise<ResourceLink[]> =>
  (await optional<LinkRow[]>(LINK_API[kind].url, [])).map((row) => toLink(kind, row));

export function fetchGraphDocument(): Promise<GraphDocumentPayload> {
  return Promise.all([
    fetch("/api/workspaces").then((response) => response.json() as Promise<WorkspaceItem[]>),
    fetch("/api/workspace-graph").then(async (response) => {
      if (!response.ok) throw new Error((await readApiError(response, "Failed to load the graph")).error);
      return response.json() as Promise<StoredGraph>;
    }),
    optional<DriveItem[]>("/api/drives", []),
    optional<McpServerItem[]>("/api/mcp-servers", []),
    fetchLinks("drive"),
    fetchLinks("mcp-server"),
  ]).then(([workspaces, graph, drives, mcpServers, driveLinks, mcpServerLinks]) => ({
    workspaces,
    graph,
    drives,
    mcpServers,
    links: [...driveLinks, ...mcpServerLinks],
  }));
}

// Answers with the edges as stored, in the order they were sent: the app mints each id, so these are
// what the canvas must adopt for a newly drawn edge.
export async function saveGraph(edges: GraphEdge[], positions: Record<string, CellPosition>): Promise<GraphEdge[]> {
  const response = await fetch("/api/workspace-graph", jsonBody("PUT", { edges, positions }));
  if (!response.ok) throw new Error((await readApiError(response, `Save failed (${response.status})`)).error);
  const stored = (await response.json()) as { edges?: GraphEdge[] };
  return stored.edges ?? [];
}

export async function createDrive(name: string, description?: string, writable?: boolean): Promise<DriveItem> {
  const response = await send("/api/drives", jsonBody("POST", { name, description, writable }), "Create failed");
  return response.json() as Promise<DriveItem>;
}

export async function deleteDrive(id: string, label: string): Promise<void> {
  await send(`/api/drives/${id}`, { method: "DELETE" }, `Failed to delete ${label}`);
}

export async function createLink({ kind, resourceId, ...link }: Omit<ResourceLink, "id">): Promise<ResourceLink> {
  const { url, idField, saveError } = LINK_API[kind];
  const response = await send(url, jsonBody("POST", { [idField]: resourceId, ...link }), saveError);
  return toLink(kind, (await response.json()) as LinkRow);
}

export async function deleteLink({ kind, id }: Pick<ResourceLink, "kind" | "id">): Promise<void> {
  const { url, saveError } = LINK_API[kind];
  await send(url, jsonBody("DELETE", { connectionId: id }), saveError);
}
