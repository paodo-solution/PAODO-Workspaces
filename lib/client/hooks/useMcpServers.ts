"use client";

import { useCallback, useState } from "react";
import type { McpServer } from "@/lib/mcpServers/store";
import type { McpServerDetails, McpServerUpdateReceipt } from "@/lib/operations/mcpServers/manage";
import { fetchJson } from "@/lib/client/fetchJson";
import { useAsyncResource } from "./useAsyncResource";
import { useNamedItems } from "./useNamedItems";

export const useMcpServers = () => useNamedItems<McpServer>("/api/mcp-servers", "MCP server");

/** One server's details. */
export function useMcpServer(id: string | null) {
  return useAsyncResource<McpServerDetails>(
    useCallback(
      (signal) => fetchJson<McpServerDetails>(`/api/mcp-servers/${id}`, signal, "Failed to load MCP server."),
      [id],
    ),
    { enabled: id !== null },
  );
}

// The server's instructions. A save shows at once and is undone if the server refuses it; it belongs to the
// details it was made on, so it never shows on another server or over a newer read.
export function useMcpInstructions(details: McpServerDetails | null) {
  const [saved, setSaved] = useState<{ on: McpServerDetails; text: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const instructions = details && saved?.on === details ? saved.text : (details?.instructions ?? null);

  const save = async (text: string) => {
    if (!details || instructions === null) return;
    setFailed(false);
    setSaved({ on: details, text });
    try {
      const res = await fetch(`/api/mcp-servers/${details.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: text }),
      });
      if (!res.ok) throw new Error("Save refused");
      const { applied } = (await res.json()) as McpServerUpdateReceipt;
      setSaved({ on: details, text: applied.instructions ?? text });
    } catch {
      setSaved({ on: details, text: instructions });
      setFailed(true);
    }
  };

  return { instructions, save, failed };
}
