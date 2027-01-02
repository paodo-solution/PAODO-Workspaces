// A workspace's third-party secrets: the shared rules (lib/operations/secrets.ts) applied to the workspace's own egress.
// Its API/MCP channels are separate (workspaceAccess).
import { getStore } from "@/lib/infra/services";
import {
  defaultSecretStore,
  listSecrets,
  storeSecret,
  type SecretDeleter,
  type SecretInput,
  type SecretStore,
  type ThirdPartySecret,
} from "@/lib/operations/secrets";
import type { WorkspaceLookup } from "./read";

export type { SecretStore, ThirdPartySecret };

/** Deletes a third-party secret. The proxy sidecar drops its spend rules when it sees the store change. */
export function deleteWorkspaceSecret(
  id: string,
  name: string,
  store: WorkspaceLookup = getStore(),
  secrets: SecretDeleter = defaultSecretStore(),
): boolean | null {
  if (!store.getWorkspace(id)) return null;
  return secrets.delete(id, name);
}

// Listed even without egress (unlike the home page), since they still exist; `blockedBy` marks the
// unspendable ones.
export function listWorkspaceSecrets(
  id: string,
  store: WorkspaceLookup = getStore(),
  secrets: Pick<SecretStore, "read"> = defaultSecretStore(),
): ThirdPartySecret[] {
  const workspace = store.getWorkspace(id);
  return workspace ? listSecrets(id, workspace, secrets) : [];
}

// Expects validateSecret's output. Returns the list shape, `blockedBy` included, so the caller learns
// at once if it can't be spent yet.
export function storeWorkspaceSecret(
  id: string,
  input: SecretInput,
  store: WorkspaceLookup = getStore(),
  secrets: SecretStore = defaultSecretStore(),
): ThirdPartySecret {
  return storeSecret(id, input, () => store.getWorkspace(id), secrets);
}
