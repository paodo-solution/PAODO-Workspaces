// Third-party secrets the credential proxy injects, for whoever holds them: a workspace, or an MCP server under its
// proxy principal. A secret is inert without egress or with every host off the allowlist (`blockedBy`).
import { deleteSecret, listSecretMeta, setSecret } from "@/lib/infra/security/workspaceSecretStore";
import { blockedHosts } from "@/lib/workspace/domain";
import type { EgressPolicy } from "@/lib/workspace/egressBlock";
import { WorkspaceUpdateFailure } from "./workspace/errors";

type SecretBlocker = "internetAccess" | "domainAllowlist";

// A secret's name, date and allowed domains. Never its value, which only the credential proxy injects.
export interface ThirdPartySecret {
  name: string;
  createdAt: string;
  /** Hosts this credential is scoped to. Independent of `internetAccess`: both must allow the call. */
  domains: string[];
  // Set only when something stops the secret working (no egress, or none of its hosts allowed), so no
  // caller mistakes a dormant secret for a live one.
  blockedBy?: SecretBlocker;
}

/** A secret as a caller supplies it. The value is write-only and never read back out of this layer. */
export interface SecretInput {
  name: string;
  value: string;
  domains: string[];
}

/** The raw per-secret metadata the store hands back, before this module derives `blockedBy` from it. */
type SecretMeta = ReturnType<typeof listSecretMeta>[number];

/** Persistence for a secret. Writing the store is the whole job — the proxy sidecar watches that file. */
export interface SecretStore {
  save(principal: string, name: string, value: string, domains: string[]): Omit<ThirdPartySecret, "blockedBy">;
  read(principal: string): SecretMeta[];
}

export interface SecretDeleter {
  delete(principal: string, name: string): boolean;
}

export function defaultSecretStore(): SecretStore & SecretDeleter {
  return {
    save: (principal, name, value, domains) => {
      setSecret(principal, name, value, domains);
      const saved = listSecretMeta(principal).find((item) => item.name === name);
      if (!saved) throw new WorkspaceUpdateFailure("failed to store third-party secret");
      return saved;
    },
    delete: deleteSecret,
    read: listSecretMeta,
  };
}

// A holder that is gone reads as no egress. Spread in, so the key is absent when nothing blocks.
function blockedFor(egress: EgressPolicy | undefined, domains: string[]): { blockedBy?: SecretBlocker } {
  if (!egress?.internetAccess) return { blockedBy: "internetAccess" };
  const blocked = blockedHosts(domains, egress.domainAllowlist);
  return blocked.length > 0 && blocked.length === domains.length ? { blockedBy: "domainAllowlist" } : {};
}

export function listSecrets(
  principal: string,
  egress: EgressPolicy,
  secrets: Pick<SecretStore, "read"> = defaultSecretStore(),
): ThirdPartySecret[] {
  return secrets
    .read(principal)
    .map(({ name, createdAt, domains }) => ({ name, createdAt, domains, ...blockedFor(egress, domains) }));
}

// `egress` is read after the write rather than before: a holder that vanished meanwhile reads as blocked, which is
// the truthful answer for a secret that can no longer be spent at all.
export function storeSecret(
  principal: string,
  input: SecretInput,
  egress: () => EgressPolicy | undefined,
  secrets: Pick<SecretStore, "save"> = defaultSecretStore(),
): ThirdPartySecret {
  const saved = secrets.save(principal, input.name, input.value, input.domains);
  return { ...saved, ...blockedFor(egress(), saved.domains) };
}
