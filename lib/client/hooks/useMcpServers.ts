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

const SAVE_FAILED = "Couldn’t save the instructions.";

// The server's instructions. A save shows at once and is undone if the server refuses it; it belongs to the
// details it was made on, so it never shows on another server or over a newer read.
export function useMcpInstructions(details: McpServerDetails | null) {
  const [saved, setSaved] = useState<{ on: McpServerDetails; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const instructions = details && saved?.on === details ? saved.text : (details?.instructions ?? null);

  const save = async (text: string) => {
    if (!details || instructions === null) return;
    setError(null);
    setSaved({ on: details, text });
    try {
      const res = await fetch(`/api/mcp-servers/${details.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: text }),
      });
      if (!res.ok) {
        const refusal = (await res.json().catch(() => null)) as { code?: string; error?: string } | null;
        // Only a refused value carries a sentence for the user; the rest would mean nothing to them.
        throw new Error(refusal?.code === "INVALID_REQUEST" && refusal.error ? refusal.error : SAVE_FAILED);
      }
      const { applied } = (await res.json()) as McpServerUpdateReceipt;
      setSaved({ on: details, text: applied.instructions ?? text });
    } catch (err) {
      setSaved({ on: details, text: instructions });
      // A network failure is a TypeError in the browser's own words.
      setError(err instanceof TypeError || !(err instanceof Error) ? SAVE_FAILED : err.message);
    }
  };

  return { instructions, save, error };
}
