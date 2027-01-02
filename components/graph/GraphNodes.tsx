import { Handle, Position, type NodeProps } from "@xyflow/react";
import { McpIcon } from "@/components/shared/McpIcon";
import { WORKSPACE_BOTTOM_HANDLE, WORKSPACE_TOP_HANDLE } from "./handles";
import { useIsWorkspaceRunning } from "./runningWorkspaces";
import { nodeData } from "./types";

// The node types the canvas renders, all pure presentation over the `data` React Flow hands
// them. They share one card (icon + name + description) and differ only in icon and handles.
function NodeCard({
  icon,
  label,
  description,
  selected,
  dragging,
  title,
  className = "",
  children,
}: {
  icon: React.ReactNode;
  label: string;
  description?: string;
  selected?: boolean;
  dragging?: boolean;
  title?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const hasDescription = Boolean(description?.trim());
  return (
    <div
      title={title}
      className={`relative bg-bg-raised border rounded-card p-[12px_14px_16px] w-[280px] shadow-sm transition-[border-color,box-shadow] duration-[140ms] hover:border-primary-2 ${selected ? "border-primary shadow-[0_0_0_2px_var(--color-primary-soft),var(--shadow-sm)]" : "border-border"} ${dragging ? "opacity-50" : ""} ${className}`}
    >
      {children}
      <div className="flex gap-3 items-center">
        <div className="flex h-[34px] w-[34px] flex-shrink-0 items-center justify-center">{icon}</div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-ms text-text whitespace-nowrap overflow-hidden text-ellipsis">{label}</div>
          {hasDescription && (
            <div className="text-xs text-text-2 mt-1 leading-[1.4] whitespace-pre-wrap line-clamp-2">{description}</div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The card fields every node type reads the same way out of React Flow's props. */
function cardProps({ data, selected, dragging }: NodeProps) {
  const { label, description } = nodeData(data);
  return { label, description, selected, dragging };
}

// Same violet as the conversation switcher's running dot; the ping only animates transform and opacity.
const RunningDot = () => (
  <span className="absolute top-2.5 right-2.5 flex h-[7px] w-[7px]" title="Agent running">
    <span className="absolute inset-0 rounded-full bg-primary-2 opacity-60 animate-ping [animation-duration:1.8s] motion-reduce:hidden" />
    <span className="relative h-full w-full rounded-full bg-primary-2" />
    <span className="sr-only">Agent running</span>
  </span>
);

export function WorkspaceNode(props: NodeProps) {
  const running = useIsWorkspaceRunning(props.id);
  return (
    <NodeCard {...cardProps(props)} icon={<AgentIcon />} title="Open workspace" className="cursor-pointer">
      {running && <RunningDot />}
      <Handle
        id={WORKSPACE_TOP_HANDLE}
        type="target"
        position={Position.Top}
        className="graph-handle"
        isConnectableStart={false}
      />
      <Handle
        id={WORKSPACE_BOTTOM_HANDLE}
        type="source"
        position={Position.Bottom}
        className="graph-handle"
        isConnectableEnd
      />
    </NodeCard>
  );
}

// Drawn inline rather than loaded as an <img>, so currentColor follows the theme's text colour.
const AgentIcon = () => (
  <svg
    viewBox="0 0 24 24"
    width="34"
    height="34"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    role="img"
    aria-label="Workspace icon"
    className="text-text"
  >
    <line x1="12" y1="4" x2="12" y2="6.5" />
    <circle cx="12" cy="3.5" r="1" fill="currentColor" stroke="none" />
    <rect x="5" y="6.5" width="14" height="12" rx="3" />
    <circle cx="9.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
    <circle cx="14.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
    <line x1="9.5" y1="15" x2="14.5" y2="15" />
    <line x1="5" y1="11" x2="3.5" y2="11" />
    <line x1="19" y1="11" x2="20.5" y2="11" />
  </svg>
);

const DriveIcon = () => (
  <svg viewBox="0 0 24 24" width="34" height="34" fill="none" aria-hidden="true" className="text-text">
    <path
      d="M3.19048 15L6.50933 6.28801C6.80476 5.5125 7.54842 5 8.3783 5H15.6217C16.4516 5 17.1952 5.5125 17.4907 6.28801L20.8095 15M18.0161 16.0161L18 16M6.375 19H17.625C19.489 19 21 17.6569 21 16C21 14.3431 19.489 13 17.625 13H6.375C4.51104 13 3 14.3431 3 16C3 17.6569 4.51104 19 6.375 19Z"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

// Two source handles let you start a link to a workspace from either side; the edges float
// (anchor to the nearest border), so two are enough.
const ResourceHandles = ({ prefix }: { prefix: string }) => (
  <>
    <Handle id={`${prefix}-top`} type="source" position={Position.Top} className="graph-handle" />
    <Handle id={`${prefix}-bottom`} type="source" position={Position.Bottom} className="graph-handle" />
  </>
);

export function DriveNode(props: NodeProps) {
  return (
    <NodeCard {...cardProps(props)} icon={<DriveIcon />} title="Open drive" className="cursor-pointer">
      <ResourceHandles prefix="drive" />
    </NodeCard>
  );
}

export function McpServerNode(props: NodeProps) {
  return (
    <NodeCard
      {...cardProps(props)}
      icon={
        <span className="text-text">
          <McpIcon size={26} />
        </span>
      }
      title="Open MCP server"
      className="cursor-pointer"
    >
      <ResourceHandles prefix="mcp-server" />
    </NodeCard>
  );
}
