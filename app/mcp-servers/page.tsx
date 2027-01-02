"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import ItemHeader from "@/components/items/ItemHeader";
import ItemSidebar, { EmptyList } from "@/components/items/ItemSidebar";
import ItemsLayout, { NoSelection, SectionTitle } from "@/components/items/ItemsLayout";
import OpenItemButton from "@/components/items/OpenItemButton";
import InstructionsBlock from "@/components/mcpServers/InstructionsBlock";
import McpServerAccess from "@/components/mcpServers/McpServerAccess";
import ToolsBlock from "@/components/mcpServers/ToolsBlock";
import { AsyncState } from "@/components/shared/AsyncState";
import { formatDate } from "@/lib/client/formatDate";
import { useMcpServer, useMcpServers } from "@/lib/client/hooks/useMcpServers";

export default function McpServersPage() {
  const router = useRouter();
  const [opening, startNavigation] = useTransition();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { items: servers, loading, error, refresh, create, rename, remove } = useMcpServers();
  const details = useMcpServer(selectedId);
  const selected = servers.find((server) => server.id === selectedId);

  const handleCreate = async (name: string) => {
    const result = await create(name);
    if (result.ok) setSelectedId(result.item.id);
    return result;
  };

  return (
    <ItemsLayout
      sidebar={
        <ItemSidebar
          title="MCP servers"
          newLabel="New MCP server"
          namePlaceholder="MCP server name"
          items={servers}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onCreate={handleCreate}
          empty={
            loading || error ? (
              <AsyncState
                loading={loading}
                error={error}
                onRetry={refresh}
                loadingLabel="Loading MCP servers…"
                errorLabel="Couldn’t load MCP servers."
              />
            ) : (
              <EmptyList>No MCP servers yet</EmptyList>
            )
          }
        />
      }
    >
      {selected ? (
        <div className="flex flex-col">
          <ItemHeader
            key={`head-${selected.id}`}
            kind="MCP server"
            name={selected.name}
            meta={`Created ${formatDate(selected.createdAt)}`}
            deleteTitle="Delete MCP server"
            onRename={(name) => rename(selected.id, name)}
            onDelete={() => remove(selected.id)}
          >
            <OpenItemButton
              label="Open MCP server"
              opening={opening}
              onClick={() => startNavigation(() => router.push(`/mcp-servers/${selected.id}`))}
            />
          </ItemHeader>

          <SectionTitle>Instructions</SectionTitle>
          <InstructionsBlock key={`instructions-${selected.id}`} server={details} />

          <ToolsBlock server={details} />
          <McpServerAccess key={`access-${selected.id}`} serverId={selected.id} />
        </div>
      ) : (
        <NoSelection
          title="No MCP server selected"
          hint="Pick an MCP server on the left, or create a new one to get started."
        />
      )}
    </ItemsLayout>
  );
}
