// The resource half of a save: delete the drives queued for removal, then reconcile resource→workspace
// links against what the server confirmed. Sequential — a link racing its drive's deletion resurrects it.
import type { Edge, Node } from "@xyflow/react";
import { createLink, deleteDrive, deleteLink, type ResourceLink } from "./graphApi";
import { normalizeWorkspaceIncomingHandle } from "./handles";
import { edgeResourceKind, nodeData } from "./types";

interface LinkSyncInput {
  edges: Edge[];
  /** Server-confirmed links, keyed by link id; updated in place as the sync progresses. */
  saved: Map<string, ResourceLink>;
  pendingDriveDeletes: Node[];
  onDriveDeleted(driveId: string): void;
}

/** Ids the canvas must adopt: a link drawn locally carries a temporary id until the server names it. */
export type RenamedEdges = Map<string, string>;

export async function syncLinks({
  edges,
  saved,
  pendingDriveDeletes,
  onDriveDeleted,
}: LinkSyncInput): Promise<RenamedEdges> {
  for (const drive of pendingDriveDeletes) {
    await deleteDrive(drive.id, nodeData(drive.data).label);
    for (const [id, link] of saved) {
      if (link.resourceId === drive.id) saved.delete(id);
    }
    onDriveDeleted(drive.id);
  }

  const isSaved = (edge: Edge) => {
    const link = saved.get(edge.id);
    return (
      !!link &&
      link.sourceHandle === edge.sourceHandle &&
      normalizeWorkspaceIncomingHandle(link.targetHandle) === edge.targetHandle
    );
  };

  const kept = new Set(edges.filter(isSaved).map((edge) => edge.id));
  for (const link of [...saved.values()].filter(({ id }) => !kept.has(id))) {
    await deleteLink(link);
    saved.delete(link.id);
  }

  const renamed: RenamedEdges = new Map();
  for (const edge of edges) {
    const kind = edgeResourceKind(edge);
    if (!kind || isSaved(edge)) continue;
    const link = await createLink({
      kind,
      resourceId: edge.source,
      workspaceId: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
    });
    saved.set(link.id, link);
    renamed.set(edge.id, link.id);
  }
  return renamed;
}
