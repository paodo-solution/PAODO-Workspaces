"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { AsyncState } from "@/components/shared/AsyncState";
import { McpIcon } from "@/components/shared/McpIcon";
import { FileTreeList } from "@/components/workspace/FileTreeList";
import { SPINNER_DELAY_MS } from "@/lib/client/hooks/useDelayed";
import { useDelayedSet } from "@/lib/client/hooks/useDelayedSet";
import { useFileTree } from "@/lib/client/hooks/useFileTree";
import { REQUIRED_FILES } from "@/lib/mcpServers/layout";

interface McpFileTreeProps {
  apiBase: string;
  activePath: string | null;
  onOpen(path: string): void;
  style?: CSSProperties;
}

const isRequired = (path: string) => (REQUIRED_FILES as readonly string[]).includes(path);

/** An MCP server's files, read only: the ones every server has on top, then whatever its code adds. */
export default function McpFileTree({ apiBase, activePath, onOpen, style }: McpFileTreeProps) {
  const { tree, initialLoading, initialError, loadingDirs, dirErrors, refreshTree, loadChildren } =
    useFileTree(apiBase);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const slowLoadingDirs = useDelayedSet(loadingDirs, SPINNER_DELAY_MS);

  // loadChildren ignores folders already loaded or in flight.
  useEffect(() => {
    for (const [path, isOpen] of Object.entries(expanded)) {
      if (isOpen) void loadChildren(path, true);
    }
  }, [expanded, loadChildren, tree]);

  const required = REQUIRED_FILES.flatMap((name) => tree.filter((node) => node.path === name));
  const others = tree.filter((node) => !isRequired(node.path));
  const bindings = {
    expanded,
    toggleExpanded: (path: string) => setExpanded((current) => ({ ...current, [path]: !current[path] })),
    loadingDirs: slowLoadingDirs,
    dirErrors,
    retryLoad: loadChildren,
    activePath,
    onOpen,
  };

  return (
    <aside className="flex flex-col bg-bg-tint overflow-hidden" style={style}>
      <div className="panel-bar px-3.5 text-ms font-semibold text-text">Files</div>
      <div className="flex-1 overflow-auto">
        {initialLoading || initialError ? (
          <AsyncState
            loading={initialLoading}
            error={initialError}
            onRetry={() => void refreshTree()}
            loadingLabel="Loading files…"
            errorLabel="Couldn’t load the files."
          />
        ) : (
          <>
            <div className="py-3">
              <div className="px-3.5 pb-1.5 text-2xs font-semibold uppercase tracking-[.08em] text-text-3">
                Required
              </div>
              {required.map((node) => (
                <FileTreeList key={node.path} nodes={[node]} fileIcon={<McpIcon size={14} />} {...bindings} />
              ))}
            </div>
            {others.length > 0 && (
              <div className="border-t border-border py-2">
                <FileTreeList nodes={others} {...bindings} />
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
