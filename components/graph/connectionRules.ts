// What a dragged link is allowed to become. Deciding and applying are split so the rules stay pure:
// every rejection message and every edge shape is here, and the hook only routes the outcome.
import { addEdge, type Connection, type Edge } from "@xyflow/react";
import { normalizeWorkspaceIncomingHandle } from "./handles";
import { EDGE_STYLE, resourceEdgeStyle } from "./edgeStyles";
import { edgeResourceKind, type ResourceKind } from "./types";

export type ConnectionOutcome =
  | { kind: "ignored" }
  | { kind: "rejected"; message: string }
  | { kind: "agent-link"; connection: Connection }
  | { kind: "resource-link"; edge: Edge; replaces?: string };

interface ConnectionContext {
  /** The kind of every node that is a resource, by id; any other node is a workspace. */
  resourceKinds: ReadonlyMap<string, ResourceKind>;
  edges: Edge[];
}

// A resource link is one edge per resource/workspace pair: re-dragging it moves its handles in place
// instead of stacking a second link on the same pair.
function resolveResourceLink(
  connection: Connection,
  kind: ResourceKind,
  fromResource: boolean,
  edges: Edge[],
): ConnectionOutcome {
  const resourceId = fromResource ? connection.source : connection.target;
  const workspaceId = fromResource ? connection.target : connection.source;
  const sourceHandle = fromResource ? connection.sourceHandle : connection.targetHandle;
  const targetHandle = normalizeWorkspaceIncomingHandle(
    fromResource ? connection.targetHandle : connection.sourceHandle,
  );
  const existing = edges.find((edge) => edge.source === resourceId && edge.target === workspaceId);
  if (existing && existing.sourceHandle === sourceHandle && existing.targetHandle === targetHandle) {
    return { kind: "ignored" };
  }
  return {
    kind: "resource-link",
    replaces: existing?.id,
    edge: {
      id: existing?.id ?? crypto.randomUUID(),
      source: resourceId,
      target: workspaceId,
      sourceHandle,
      targetHandle,
      ...resourceEdgeStyle(kind),
    },
  };
}

/** Agent calls flow one way down the graph; a link back up would let two agents call each other. */
function wouldCreateCycle(edges: Edge[], source: string, target: string): boolean {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (edgeResourceKind(edge)) continue;
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, []);
    adjacency.get(edge.source)!.push(edge.target);
  }
  const visited = new Set<string>();
  const queue = [target];
  while (queue.length) {
    const node = queue.shift()!;
    if (node === source) return true;
    if (visited.has(node)) continue;
    visited.add(node);
    for (const next of adjacency.get(node) ?? []) queue.push(next);
  }
  return false;
}

export function resolveConnection(
  connection: Connection,
  { resourceKinds, edges }: ConnectionContext,
): ConnectionOutcome {
  if (!connection.source || !connection.target) return { kind: "ignored" };
  if (connection.source === connection.target) {
    return { kind: "rejected", message: "A node cannot connect to itself." };
  }
  const sourceKind = resourceKinds.get(connection.source);
  const targetKind = resourceKinds.get(connection.target);
  if (sourceKind && targetKind) {
    const noun = sourceKind === "drive" && targetKind === "drive" ? "Drives" : "MCP servers";
    return { kind: "rejected", message: `${noun} can only connect to workspaces.` };
  }
  const kind = sourceKind ?? targetKind;
  if (kind) return resolveResourceLink(connection, kind, sourceKind !== undefined, edges);
  if (wouldCreateCycle(edges, connection.source, connection.target)) {
    return { kind: "rejected", message: "Loop detected — agents cannot call back up the chain." };
  }
  return { kind: "agent-link", connection };
}

/** Fold an accepted outcome into the edge list. */
export function applyConnection(outcome: ConnectionOutcome, edges: Edge[]): Edge[] {
  if (outcome.kind === "agent-link") return addEdge({ ...outcome.connection, ...EDGE_STYLE }, edges);
  if (outcome.kind !== "resource-link") return edges;
  const { edge, replaces } = outcome;
  return replaces ? edges.map((candidate) => (candidate.id === replaces ? edge : candidate)) : [...edges, edge];
}
