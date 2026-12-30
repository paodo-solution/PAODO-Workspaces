"use client";

// Composes the graph page: document state (useGraphDocument), the canvas, and the chrome around it.
import { useCallback, useState } from "react";
import type { Node } from "@xyflow/react";
import { useTransientMessage } from "@/lib/client/hooks/useTransientMessage";
import TopBar from "@/components/layout/TopBar";
import { AsyncState } from "@/components/shared/AsyncState";
import DriveForm from "./DriveForm";
import GraphCanvas from "./GraphCanvas";
import GraphToolbar from "./GraphToolbar";
import UnsavedChangesModal from "./UnsavedChangesModal";
import { resourceKind } from "./types";
import { useGraphDocument } from "./useGraphDocument";
import { useNavigationGuard } from "./useNavigationGuard";
import { useRunningWorkspaces } from "./useRunningWorkspaces";

export default function GraphEditor() {
  const [error, showError] = useTransientMessage(3000);
  const [showDriveForm, setShowDriveForm] = useState(false);
  const {
    nodes,
    edges,
    ready,
    loadError,
    reload,
    saved,
    isDirty,
    pendingDriveDeletes,
    selection,
    onNodesChange,
    onEdgesChange,
    onConnect,
    onNodeDragStart,
    onNodeDragStop,
    deleteSelection,
    createDrive,
    save,
  } = useGraphDocument({ showError });
  const { guardedNavigate, isPrompting, leave, dismiss } = useNavigationGuard(isDirty);
  const runningWorkspaceIds = useRunningWorkspaces();

  const onNodeDoubleClick = useCallback(
    (_: React.MouseEvent, node: Node) => {
      const kind = resourceKind(node);
      const section = kind === "mcp-server" ? "mcp-servers" : (kind ?? "workspace");
      guardedNavigate(`/${section}/${node.id}`);
    },
    [guardedNavigate],
  );

  const handleSaveAndLeave = useCallback(async () => {
    if (await save()) leave();
  }, [leave, save]);

  return (
    <div className="h-screen flex flex-col bg-bg-tint">
      <TopBar error={error} navigate={guardedNavigate} />

      <div className="flex-1 min-h-0 relative">
        <div className="absolute top-3 right-3 z-20 flex flex-col items-end gap-2 pointer-events-none *:pointer-events-auto">
          <GraphToolbar
            isDirty={isDirty}
            saved={saved}
            selectionLabel={selection.label}
            onAddDrive={() => setShowDriveForm((visible) => !visible)}
            onDeleteSelection={deleteSelection}
            onSave={() => void save()}
          />
          {showDriveForm && <DriveForm onCreate={createDrive} onClose={() => setShowDriveForm(false)} />}
        </div>
        {ready && (
          <GraphCanvas
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeDragStart={onNodeDragStart}
            onNodeDragStop={onNodeDragStop}
            onNodeDoubleClick={onNodeDoubleClick}
            runningWorkspaceIds={runningWorkspaceIds}
          />
        )}
        {!ready && (
          <AsyncState
            loading={!loadError}
            error={loadError}
            onRetry={reload}
            loadingLabel="Loading graph…"
            errorLabel="Couldn’t load the graph."
            className="absolute inset-0 text-sm"
          />
        )}
      </div>

      {isPrompting && (
        <UnsavedChangesModal
          pendingDriveDeletes={pendingDriveDeletes}
          onSaveAndLeave={() => void handleSaveAndLeave()}
          onLeave={leave}
          onCancel={dismiss}
        />
      )}
    </div>
  );
}
