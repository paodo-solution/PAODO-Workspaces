// Drive browser: FileTreePanel and FileViewer on the drive file API. Passive storage, so no chat or socket.
"use client";

import { use, useState, useEffect, useRef, useCallback } from "react";
import DriveHeader from "@/components/drive/DriveHeader";
import FileTreePanel from "@/components/workspace/FileTreePanel";
import FileViewer, { type FileViewerHandle } from "@/components/workspace/FileViewer";
import TopBar from "@/components/layout/TopBar";
import ConfirmModal from "@/components/shared/ConfirmModal";
import { useDragResize } from "@/lib/client/hooks/useDragResize";
import { remapMovedPath } from "@/lib/client/fileMove";

export default function DrivePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const apiBase = `/api/drives/${id}`;

  const [driveName, setDriveName] = useState("");
  // null until loaded, so the toggle never shows a state the drive may not have.
  const [writable, setWritable] = useState<boolean | null>(null);
  const [savingAccess, setSavingAccess] = useState(false);
  // The access the user asked for, held until they confirm it.
  const [pendingAccess, setPendingAccess] = useState<boolean | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(260);
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<FileViewerHandle>(null);

  useEffect(() => {
    fetch(`/api/drives/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.name) setDriveName(d.name);
        if (d) setWritable(d.writable === true);
      })
      .catch(() => {});
  }, [id]);

  // Agents only: this page, the API and the CLI write to every drive whatever it is set to.
  const changeAccess = async (next: boolean) => {
    setSavingAccess(true);
    setAccessError(null);
    try {
      const response = await fetch(apiBase, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ writable: next }),
      });
      if (!response.ok) throw new Error(`Failed to change agent access (${response.status})`);
      setWritable(next);
    } catch (err) {
      setAccessError(err instanceof Error ? err.message : "Failed to change agent access");
    } finally {
      setSavingAccess(false);
      setPendingAccess(null);
    }
  };

  const startColDrag = useDragResize({
    onDragChange: setIsDragging,
    onMove: (e) => {
      if (!containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      setLeftWidth(Math.max(220, Math.min(500, e.clientX - rect.left)));
    },
  });

  // A save/upload/delete in this view should refresh the tree (no agent socket to do it for us).
  const refreshTree = useCallback(() => setTreeRefreshKey((k) => k + 1), []);

  return (
    <div className="h-screen flex flex-col bg-bg-tint">
      <TopBar error={accessError} />

      <div ref={containerRef} className="flex-1 min-h-0 flex" style={{ userSelect: isDragging ? "none" : "auto" }}>
        <FileTreePanel
          apiBase={apiBase}
          workspaceId={id}
          workspaceName={driveName || "Drive"}
          header={
            <DriveHeader
              name={driveName || "Drive"}
              writable={writable}
              saving={savingAccess}
              onChangeAccess={setPendingAccess}
            />
          }
          selectedPath={selectedFile}
          onFileSelect={(path) => {
            setSelectedFile(path);
            setViewerOpen(true);
          }}
          onDeletedPaths={(paths) => {
            if (selectedFile && paths.includes(selectedFile)) {
              setSelectedFile(null);
              setViewerOpen(false);
            }
            refreshTree();
          }}
          onMoveStarted={(sourcePath) => viewerRef.current?.notifyFileMoveStarted(sourcePath)}
          onMoveCancelled={(sourcePath) => viewerRef.current?.notifyFileMoveCancelled(sourcePath)}
          // No refreshTree here: unlike a delete, the panel has already refetched the tree itself
          // by the time it reports the move.
          onMovedPath={(sourcePath, destinationPath) => {
            viewerRef.current?.notifyFileMoved(sourcePath, destinationPath);
            setSelectedFile((current) => remapMovedPath(current, sourcePath, destinationPath));
          }}
          refreshKey={treeRefreshKey}
          style={{ width: leftWidth, flex: "none" }}
        />
        <div className="ws-divider" onMouseDown={startColDrag} />
        <div className="flex-1 min-w-0 flex flex-col bg-bg relative">
          {isDragging && <div className="absolute inset-0 z-10" />}
          {viewerOpen ? (
            <FileViewer
              ref={viewerRef}
              apiBase={apiBase}
              workspaceId={id}
              filePath={selectedFile}
              onClose={() => {
                setViewerOpen(false);
                setSelectedFile(null);
              }}
              onSelfWrite={refreshTree}
            />
          ) : (
            <div className="flex-1 grid place-items-center text-text-3 text-sm p-6 text-center">
              Select a file from the tree to view its contents
            </div>
          )}
        </div>
      </div>

      {pendingAccess !== null && (
        <ConfirmModal
          title={pendingAccess ? "Let agents edit this drive?" : "Make this drive read-only for agents?"}
          confirmLabel={pendingAccess ? "Allow edits" : "Make read-only"}
          busyLabel="Saving…"
          busy={savingAccess}
          onConfirm={() => void changeAccess(pendingAccess)}
          onCancel={() => setPendingAccess(null)}
        >
          {pendingAccess
            ? `Every agent connected to “${driveName || "this drive"}” will be able to create, change and delete its files.`
            : `Connected agents will still read “${driveName || "this drive"}” but can no longer change it.`}
        </ConfirmModal>
      )}
    </div>
  );
}
