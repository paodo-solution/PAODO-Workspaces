import { AsyncState } from "@/components/shared/AsyncState";
import type { AsyncResource } from "@/lib/client/hooks/useAsyncResource";
import { TOOLS_FILE } from "@/lib/mcpServers/layout";
import type { McpServerDetails } from "@/lib/operations/mcpServers/manage";

/** The tools tools.json declares. For information only: they are changed in the files. */
export default function ToolsBlock({ server }: { server: AsyncResource<McpServerDetails> }) {
  return (
    <section className="mt-4 border border-border rounded-card bg-bg-tint p-[14px_16px]">
      <h2 className="m-0 mb-3 text-ms font-semibold text-text">Tools</h2>
      {server.data ? (
        <ToolList tools={server.data.tools} />
      ) : (
        <AsyncState
          loading={server.loading}
          error={server.error}
          onRetry={server.reload}
          loadingLabel="Loading tools…"
          errorLabel="Couldn’t load the tools."
        />
      )}
    </section>
  );
}

function ToolList({ tools }: { tools: McpServerDetails["tools"] }) {
  if (tools === null) {
    return <p className="m-0 text-ms text-text-3">{TOOLS_FILE} can’t be read. Open the MCP server to check it.</p>;
  }
  if (tools.length === 0) return <p className="m-0 text-ms text-text-3">No tools yet</p>;
  return (
    <ul className="m-0 p-0 list-none flex flex-col gap-2">
      {tools.map(({ name, description }, index) => (
        // A file written by hand can declare a name twice; the push will refuse it, the page just shows it.
        <li key={`${index}-${name}`} className="border border-border rounded bg-bg p-[8px_12px]">
          <div className="font-mono text-ms text-text break-words">{name}</div>
          {description && <p className="m-0 text-xs text-text-2 leading-[1.5] line-clamp-2">{description}</p>}
        </li>
      ))}
    </ul>
  );
}
