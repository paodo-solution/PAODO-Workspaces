// An MCP server's files, read only: they are written from the CLI. Its settings are on the MCP servers page.
"use client";

import { use, useRef, useState } from "react";
import ContextBar from "@/components/layout/ContextBar";
import TopBar from "@/components/layout/TopBar";
import McpFileTree from "@/components/mcpServers/McpFileTree";
import { AsyncState } from "@/components/shared/AsyncState";
import FileViewer from "@/components/workspace/FileViewer";
import { useDragResize } from "@/lib/client/hooks/useDragResize";
import { useMcpServer } from "@/lib/client/hooks/useMcpServers";
import { SERVER_FILE } from "@/lib/mcpServers/layout";

export default function McpServerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const apiBase = `/api/mcp-servers/${id}`;
  const { data: server, loading, error, reload } = useMcpServer(id);
  const [openFile, setOpenFile] = useState<string | null>(SERVER_FILE);
  const [treeWidth, setTreeWidth] = useState(260);
  const [isDragging, setIsDragging] = useState(false);
  const panelsRef = useRef<HTMLDivElement>(null);

  const startDrag = useDragResize({
    onDragChange: setIsDragging,
    onMove: (event) => {
      if (!panelsRef.current) return;
      const { left } = panelsRef.current.getBoundingClientRect();
      setTreeWidth(Math.max(220, Math.min(500, event.clientX - left)));
    },
  });

  return (
    <div className="h-screen flex flex-col bg-bg-tint">
      <TopBar />
      <ContextBar section="MCP servers" name={server?.name ?? ""} />
      {error ? (
        <AsyncState loading={loading} error onRetry={reload} errorLabel="Couldn’t load this MCP server." />
      ) : (
        <div ref={panelsRef} className="flex-1 min-h-0 flex" style={{ userSelect: isDragging ? "none" : "auto" }}>
          <McpFileTree
            apiBase={apiBase}
            activePath={openFile}
            onOpen={setOpenFile}
            style={{ width: treeWidth, flex: "none" }}
          />
          <div className="ws-divider" onMouseDown={startDrag} />
          <div className="flex-1 min-w-0 flex flex-col bg-bg relative">
            {isDragging && <div className="absolute inset-0 z-10" />}
            <FileViewer
              readOnly
              apiBase={apiBase}
              workspaceId={id}
              filePath={openFile}
              onClose={() => setOpenFile(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
