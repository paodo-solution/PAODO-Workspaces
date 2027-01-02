"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import ApiAccessBlock from "@/components/home/ApiAccessBlock";
import AgentLoopBlock from "@/components/home/AgentLoopBlock";
import ModelBlock from "@/components/home/ModelBlock";
import EnvVarsBlock from "@/components/home/EnvVarsBlock";
import McpBlock from "@/components/home/McpBlock";
import InternetAccessBlock from "@/components/home/InternetAccessBlock";
import EditableText from "@/components/items/EditableText";
import ItemHeader from "@/components/items/ItemHeader";
import ItemSidebar, { EmptyList } from "@/components/items/ItemSidebar";
import ItemsLayout, { NoSelection, SectionTitle } from "@/components/items/ItemsLayout";
import OpenItemButton from "@/components/items/OpenItemButton";
import { AsyncState } from "@/components/shared/AsyncState";
import { Spinner } from "@/components/shared/Spinner";
import { formatDate } from "@/lib/client/formatDate";
import { useWorkspaces } from "@/lib/client/hooks/useWorkspaces";
import { useWorkspaceDescription } from "@/lib/client/hooks/useWorkspaceDescription";
import { useInternetAccess } from "@/lib/client/hooks/useInternetAccess";
import { useWorkspaceDetails } from "@/lib/client/hooks/useWorkspaceDetails";
import { useWorkspaceStorage } from "@/lib/client/hooks/useWorkspaceStorage";
import { SPINNER_DELAY_MS, useDelayed } from "@/lib/client/hooks/useDelayed";
import { formatBytes } from "@/lib/uploads/limits";
import { MAX_WORKSPACE_DESCRIPTION_LENGTH } from "@/lib/workspace/limits";

export default function HomePage() {
  const router = useRouter();
  const [openingWorkspace, startWorkspaceNavigation] = useTransition();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const {
    items: workspaces,
    loading: workspacesLoading,
    error: workspacesError,
    refresh: refreshWorkspaces,
    create,
    rename,
    remove,
  } = useWorkspaces();
  const meta = useWorkspaceDetails(selectedId);
  const storage = useWorkspaceStorage(selectedId);
  const showMetaSpinner = useDelayed(meta.loading, SPINNER_DELAY_MS);
  const {
    description,
    loading: descriptionLoading,
    error: descriptionError,
    reload: reloadDescription,
    save: saveDescription,
  } = useWorkspaceDescription(selectedId, meta);
  const {
    enabled: internetAccess,
    loading: internetLoading,
    error: internetError,
    reload: reloadInternet,
    toggle: toggleInternetAccess,
    allowlist,
    toggleDomainRestriction,
    addAllowedDomain,
    removeAllowedDomain,
  } = useInternetAccess(selectedId && `/api/workspaces/${selectedId}`);

  // Bumped when Settings closes to re-read the model catalog: provider keys edited there drive ModelBlock's
  // "cannot run" warning, which is only visible once the modal is shut.
  const [catalogVersion, setCatalogVersion] = useState(0);

  const selected = workspaces.find((w) => w.id === selectedId);

  const handleCreate = async (name: string) => {
    const result = await create(name);
    if (result.ok) setSelectedId(result.item.id);
    return result;
  };

  const handleDelete = async (id: string) => {
    await remove(id);
    setSelectedId((current) => (current === id ? null : current));
  };

  // The date shows with metadata; the slow disk size has its own spinner and retry.
  const metaLine = meta.loading ? (
    showMetaSpinner ? (
      <span className="inline-flex items-center gap-1 text-text-3 align-middle">
        <Spinner className="w-3 h-3" /> loading…
      </span>
    ) : null
  ) : meta.error ? (
    <button className="linkbtn text-text-3" onClick={meta.reload}>
      details unavailable — retry
    </button>
  ) : meta.data ? (
    <>
      Created {formatDate(meta.data.createdAt)}
      {" · "}
      {storage.data ? (
        <span
          title={`Files ${formatBytes(storage.data.breakdown.workspace)} · Deps ${formatBytes(
            storage.data.breakdown.home,
          )} · History ${formatBytes(storage.data.breakdown.versioning)}`}
        >
          {formatBytes(storage.data.bytes)} on disk
        </span>
      ) : storage.error ? (
        <button className="linkbtn text-text-3" onClick={storage.reload}>
          size unavailable — retry
        </button>
      ) : (
        <span className="inline-flex items-center gap-1 text-text-3 align-middle">
          <Spinner className="w-3 h-3" /> sizing…
        </span>
      )}
    </>
  ) : null;

  return (
    <ItemsLayout
      onSettingsClose={() => setCatalogVersion((version) => version + 1)}
      sidebar={
        <ItemSidebar
          title="Workspaces"
          newLabel="New workspace"
          namePlaceholder="Workspace name"
          items={workspaces}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onCreate={handleCreate}
          empty={
            workspacesLoading || workspacesError ? (
              <AsyncState
                loading={workspacesLoading}
                error={workspacesError}
                onRetry={refreshWorkspaces}
                loadingLabel="Loading workspaces…"
                errorLabel="Couldn’t load workspaces."
              />
            ) : (
              <EmptyList>No workspaces yet</EmptyList>
            )
          }
        />
      }
    >
      {selected ? (
        <div className="flex flex-col">
          <ItemHeader
            key={`head-${selected.id}`}
            kind="Workspace"
            name={selected.name}
            meta={metaLine}
            deleteTitle="Delete workspace"
            onRename={(name) => rename(selected.id, name)}
            onDelete={() => handleDelete(selected.id)}
          >
            <OpenItemButton
              label="Open workspace"
              opening={openingWorkspace}
              onClick={() => startWorkspaceNavigation(() => router.push(`/workspace/${selected.id}`))}
            />
          </ItemHeader>

          <SectionTitle>Description</SectionTitle>
          {descriptionLoading || descriptionError ? (
            <div
              className="flex items-center justify-center border border-border rounded-card bg-bg-tint"
              style={{ height: 240 }}
            >
              <AsyncState
                loading={descriptionLoading}
                error={descriptionError}
                onRetry={reloadDescription}
                loadingLabel="Loading description…"
                errorLabel="Couldn’t load the description."
              />
            </div>
          ) : (
            <EditableText
              key={`desc-${selected.id}`}
              value={description}
              maxLength={MAX_WORKSPACE_DESCRIPTION_LENGTH}
              emptyText="Add a description for this workspace…"
              placeholder="What is this workspace for?"
              onChange={saveDescription}
            />
          )}
          <ApiAccessBlock key={`api-${selected.id}`} wsId={selected.id} />
          <McpBlock key={`mcp-${selected.id}`} wsId={selected.id} />
          <AgentLoopBlock key={`loop-${selected.id}`} wsId={selected.id} workspace={meta} />
          <ModelBlock
            key={`model-${selected.id}`}
            wsId={selected.id}
            workspace={meta}
            catalogVersion={catalogVersion}
          />
          <InternetAccessBlock
            key={`net-${selected.id}`}
            offNote="This workspace's container has no network route to the internet. apt/pip/npm installs, web requests, and configured secret-domain access are all blocked. Safe to leave the agent running unattended."
            enabled={internetAccess}
            onToggle={toggleInternetAccess}
            allowlist={allowlist}
            onToggleDomainRestriction={toggleDomainRestriction}
            onAddAllowedDomain={addAllowedDomain}
            onRemoveAllowedDomain={removeAllowedDomain}
            loading={internetLoading}
            error={internetError}
            onRetry={reloadInternet}
          />
          {internetAccess && (
            <EnvVarsBlock key={`env-${selected.id}`} apiBase={`/api/workspaces/${selected.id}`} allowlist={allowlist} />
          )}
        </div>
      ) : (
        <NoSelection
          title="No workspace selected"
          hint="Pick a workspace on the left, or create a new one to get started."
        />
      )}
    </ItemsLayout>
  );
}
