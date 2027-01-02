"use client";

import EnvVarsBlock from "@/components/home/EnvVarsBlock";
import InternetAccessBlock from "@/components/home/InternetAccessBlock";
import { useInternetAccess } from "@/lib/client/hooks/useInternetAccess";

/** What an MCP server's tools can reach, and the secrets they use there: the workspaces' own blocks. */
export default function McpServerAccess({ serverId }: { serverId: string }) {
  const apiBase = `/api/mcp-servers/${serverId}`;
  const access = useInternetAccess(apiBase);
  return (
    <>
      <InternetAccessBlock
        enabled={access.enabled}
        offNote="This MCP server's tools can't reach the internet. Turning it on affects its tools only, not the workspaces that use them."
        onToggle={access.toggle}
        allowlist={access.allowlist}
        onToggleDomainRestriction={access.toggleDomainRestriction}
        onAddAllowedDomain={access.addAllowedDomain}
        onRemoveAllowedDomain={access.removeAllowedDomain}
        loading={access.loading}
        error={access.error}
        onRetry={access.reload}
      />
      {access.enabled && <EnvVarsBlock apiBase={apiBase} allowlist={access.allowlist} />}
    </>
  );
}
