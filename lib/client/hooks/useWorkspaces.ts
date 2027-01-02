"use client";

import { useNamedItems } from "./useNamedItems";

export const useWorkspaces = () => useNamedItems("/api/workspaces", "workspace");
