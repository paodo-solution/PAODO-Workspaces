// A main page's list of named items (workspaces, MCP servers) and its create/rename/delete, re-reading after
// each. Mutations return a MutationResult, since a rejected name is shown inline, not thrown.
"use client";

import { useCallback } from "react";
import { readApiError, type ApiFailure, type MutationResult } from "@/lib/client/apiError";
import { fetchJson } from "@/lib/client/fetchJson";
import { useAsyncResource } from "./useAsyncResource";

export interface NamedItem {
  id: string;
  name: string;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

/** `endpoint` is the collection's route; `noun` names one item in error messages. */
export function useNamedItems<T extends NamedItem>(endpoint: string, noun: string) {
  const {
    data,
    loading,
    error,
    reload: refresh,
  } = useAsyncResource<T[]>(
    useCallback((signal) => fetchJson<T[]>(endpoint, signal, `Failed to load ${noun}s.`), [endpoint, noun]),
  );

  const create = useCallback(
    async (name: string): Promise<{ ok: true; item: T } | ApiFailure> => {
      const res = await fetch(endpoint, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ name }) });
      if (!res.ok) return readApiError(res, `Failed to create ${noun}.`);
      const item = (await res.json()) as T;
      await refresh();
      return { ok: true, item };
    },
    [endpoint, noun, refresh],
  );

  const rename = useCallback(
    async (id: string, name: string): Promise<MutationResult> => {
      const res = await fetch(`${endpoint}/${id}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ name }),
      });
      if (!res.ok) return readApiError(res, `Failed to rename ${noun}.`);
      await refresh();
      return { ok: true };
    },
    [endpoint, noun, refresh],
  );

  const remove = useCallback(
    async (id: string) => {
      await fetch(`${endpoint}/${id}`, { method: "DELETE" });
      await refresh();
    },
    [endpoint, refresh],
  );

  return { items: data ?? [], loading, error, refresh, create, rename, remove };
}
