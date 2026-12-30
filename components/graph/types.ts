// The vocabulary every graph module shares: what a node carries, and how to tell the kinds apart.
// A resource (drive, MCP server) is linked to the workspaces that may use it; it takes no part in agent calls.
import type { Edge, Node } from "@xyflow/react";

export type ResourceKind = "drive" | "mcp-server";

export interface GraphNodeData {
  label: string;
  description?: string;
  /** Absent on a workspace. */
  kind?: ResourceKind;
}

/** Read a React Flow node's untyped `data` bag as the shape this editor always writes. */
export const nodeData = (data: Node["data"]) => data as unknown as GraphNodeData;

export const resourceKind = (node: Node): ResourceKind | undefined => nodeData(node.data)?.kind;

export const isDriveNode = (node: Node) => resourceKind(node) === "drive";

/** What a resource link joins to its workspace; undefined for an agent call. */
export const edgeResourceKind = (edge: Edge): ResourceKind | undefined => edge.data?.kind as ResourceKind | undefined;

/** One wording for the destructive half of a save, shown both in the modal and the confirm(). */
export function driveDeleteWarning(drives: Node[]): string {
  const names = drives.map((drive) => nodeData(drive.data).label).join(", ");
  return `Saving permanently deletes ${names} and everything stored in ${drives.length > 1 ? "them" : "it"}.`;
}
