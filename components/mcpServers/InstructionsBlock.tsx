"use client";

import EditableText from "@/components/items/EditableText";
import { AsyncState } from "@/components/shared/AsyncState";
import type { AsyncResource } from "@/lib/client/hooks/useAsyncResource";
import { useMcpInstructions } from "@/lib/client/hooks/useMcpServers";
import { MAX_INSTRUCTIONS_LENGTH, SERVER_FILE } from "@/lib/mcpServers/layout";
import type { McpServerDetails } from "@/lib/operations/mcpServers/manage";

/** The server's instructions, saved to mcp-server.json. Key it by server id. */
export default function InstructionsBlock({ server }: { server: AsyncResource<McpServerDetails> }) {
  const { instructions, save, failed } = useMcpInstructions(server.data);

  if (instructions === null) {
    return (
      <div className="flex items-center justify-center border border-border rounded-card bg-bg-tint h-[240px]">
        {server.data ? (
          <p className="m-0 px-6 text-center text-text-3">
            {SERVER_FILE} can’t be read. Open the MCP server to check it.
          </p>
        ) : (
          <AsyncState
            loading={server.loading}
            error={server.error}
            onRetry={server.reload}
            loadingLabel="Loading instructions…"
            errorLabel="Couldn’t load the instructions."
          />
        )}
      </div>
    );
  }

  return (
    <>
      <EditableText
        value={instructions}
        maxLength={MAX_INSTRUCTIONS_LENGTH}
        emptyText="Add instructions for this MCP server…"
        placeholder="When and how should agents use this MCP server?"
        onChange={save}
      />
      {failed && (
        <div role="alert" className="text-xs text-danger mt-1">
          Couldn’t save the instructions.
        </div>
      )}
    </>
  );
}
