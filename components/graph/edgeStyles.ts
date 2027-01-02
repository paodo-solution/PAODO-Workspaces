// How the two edge kinds are drawn. Shared by the loader (rebuilding saved edges) and the
// connection rules (drawing a new one), so a restyle never leaves the two disagreeing.
import { MarkerType } from "@xyflow/react";
import type { ResourceKind } from "./types";

const EDGE_COLOR = "var(--color-text-3)";

// The arrowhead takes the line's colour, so a link reads as one stroke.
export const EDGE_STYLE = {
  type: "floating" as const,
  style: { stroke: EDGE_COLOR, strokeWidth: 1.5 },
  markerEnd: { type: MarkerType.ArrowClosed, color: EDGE_COLOR },
};

/** A resource link: dashed, with no arrow since nothing is called along it. */
export const resourceEdgeStyle = (kind: ResourceKind) => ({
  type: "floating" as const,
  style: { stroke: EDGE_COLOR, strokeWidth: 1.5, strokeDasharray: "5 4" },
  data: { kind },
});
