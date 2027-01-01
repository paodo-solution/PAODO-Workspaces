// A workspace's third-party secrets: what a caller may send, and the shared rules (lib/operations/secrets.ts) applied
// to the workspace's own egress. Its API/MCP channels are separate (workspaceAccess).
import { getStore } from "@/lib/infra/services";
import { RESERVED_SECRET_NAMES } from "@/lib/infra/security/workspaceSecretStore";
import {
  defaultSecretStore,
  listSecrets,
  storeSecret,
  type SecretDeleter,
  type SecretInput,
  type SecretStore,
  type ThirdPartySecret,
} from "@/lib/operations/secrets";
import { isValidDomain } from "@/lib/workspace/domain";
import { WorkspaceUpdateError } from "./errors";
import type { WorkspaceLookup } from "./read";

export type { SecretStore, ThirdPartySecret };

// Exported so callers that publish an input contract (the CLI's schema) state the same rule this
// validates, instead of a copy that drifts.
export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

// Re-exported so the CLI schema states the same rule; defined in the store, which enforces it at injection.
export { RESERVED_SECRET_NAMES };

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

// Pure; hosts compared normalized. Takes `unknown` since the object comes straight off the wire, and
// every rejection is a WorkspaceUpdateError, never a TypeError 500.
export function validateSecret(input: unknown): SecretInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceUpdateError("secret must be an object with name, value and domains");
  }
  const { name, value, domains } = input as Partial<Record<keyof SecretInput, unknown>>;

  // Type checked first, so a missing and a wrong-typed field get the same message naming the accepted form.
  if (typeof name !== "string" || !SECRET_NAME_RE.test(name)) {
    throw new WorkspaceUpdateError("name must be uppercase letters, digits, and underscores (e.g. OPENAI_KEY)");
  }
  if (RESERVED_SECRET_NAMES.has(name)) {
    throw new WorkspaceUpdateError(`${name} is used by the workspace container itself — choose another name`);
  }
  if (typeof value !== "string" || !value.trim()) throw new WorkspaceUpdateError("value required");
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new WorkspaceUpdateError("add at least one allowed domain");
  }
  for (const raw of domains) {
    if (typeof raw !== "string" || !isValidDomain(raw)) {
      throw new WorkspaceUpdateError("each allowed domain must be a hostname the key is sent to (e.g. api.openai.com)");
    }
  }
  return { name, value, domains };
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
