// Per-workspace internet policy the proxy checks before any tunnel: off (backing up the detached sidecar)
// or restricted to exact hosts. On disk because the sidecar is a separate process: the app writes, the sidecar only reloads.
import path from "path";
import { readFileSync } from "fs";
import { PROXY_CA_ROOT } from "./proxyCaPaths";
import { atomicSaveJson, readJson } from "../jsonPersist";
import { globalSingleton } from "../globalSingleton";
import { createLogger } from "../logger";
import { isMcpPrincipal } from "./mcpProxyIdentity";
import type { DomainAllowlist } from "../../workspace/types";
import { enforcedDomains, isHostAllowed } from "../../workspace/domain";

const log = createLogger("internetAccessPolicy");
// Beside the CA so the sidecar mounts that one small directory, never the workspaces volume.
const FILE = path.join(PROXY_CA_ROOT, "internet-access.json");
export const INTERNET_ACCESS_POLICY_FILE = FILE;

// id -> false (internet off), true (open) or the hosts it may reach (restricted). Sparse: an absent key means
// open for a workspace, matching WorkspaceMetadata.internetAccess's default, and off for an MCP server.
type Entry = boolean | string[];
type Store = Record<string, Entry>;

// Fixed reference, shared across every module instance via globalSingleton — mutated in place
// everywhere below (never reassigned) so all instances keep seeing the same state.
const store: Store = globalSingleton<Store>("internetAccessPolicy", () => readJson<Store>(FILE, {}));

const defaultEntry = (id: string): boolean => !isMcpPrincipal(id);

// Off wins over the allowlist; what matches the id's default writes nothing, a restricted empty one writes [] (no host).
// Re-enabling internet access therefore brings back exactly the restriction the workspace had.
function entryFor(id: string, enabled: boolean, allowlist?: DomainAllowlist): Entry | undefined {
  const domains = enforcedDomains(allowlist);
  const entry = enabled && domains ? [...domains] : enabled;
  return entry === defaultEntry(id) ? undefined : entry;
}

function putEntry(wsId: string, entry: Entry | undefined): void {
  if (entry === undefined) delete store[wsId];
  else store[wsId] = entry;
}

// A failed save restores the old entry, or the next save for any workspace would persist this one anyway.
export function setInternetAccessPolicy(wsId: string, enabled: boolean, allowlist?: DomainAllowlist): void {
  const previous = store[wsId];
  putEntry(wsId, entryFor(wsId, enabled, allowlist));
  try {
    atomicSaveJson(FILE, store);
  } catch (err) {
    putEntry(wsId, previous);
    log.error(
      { event: "internet_access_policy_save_failed", outcome: "policy_change_not_persisted", err, wsId },
      "failed to persist internet-access policy",
    );
    throw err;
  }
}

export function isInternetAccessEnabled(wsId: string): boolean {
  return (store[wsId] ?? defaultEntry(wsId)) !== false;
}

/** The exact hosts a restricted workspace may reach, or null when it isn't restricted. */
export function allowedDomainsFor(wsId: string): readonly string[] | null {
  const entry = store[wsId];
  return Array.isArray(entry) ? entry : null;
}

export type AccessDecision = "allowed" | "internet_off" | "domain_not_allowed";

/** Whether `wsId` may reach `hostname`; without a host, only whether its internet access is on. */
export function checkAccess(wsId: string, hostname?: string): AccessDecision {
  if (!isInternetAccessEnabled(wsId)) return "internet_off";
  if (hostname === undefined || isHostAllowed(allowedDomainsFor(wsId), hostname)) return "allowed";
  return "domain_not_allowed";
}

export function deleteInternetAccessPolicy(wsId: string): void {
  if (!(wsId in store)) return;
  delete store[wsId];
  atomicSaveJson(FILE, store);
}

/** A workspace, or an MCP server under its principal, as its registry records it. The registry is the primary record; this file mirrors it. */
export interface InternetAccessRecord {
  id: string;
  internetAccess?: boolean;
  domainAllowlist?: DomainAllowlist;
}

const sameEntry = (a: Entry | undefined, b: Entry | undefined) => JSON.stringify(a) === JSON.stringify(b);

// Rebuilds the mirror from the registries at startup: a workspace's missing entry reads as open, so a stale
// mirror fails open. Throws if the file can't be written and read back, which startup treats as fatal.
export function reconcileInternetAccessPolicy(workspaces: InternetAccessRecord[]): void {
  const expected = new Map<string, Entry>();
  for (const w of workspaces) {
    const entry = entryFor(w.id, w.internetAccess ?? defaultEntry(w.id), w.domainAllowlist);
    if (entry !== undefined) expected.set(w.id, entry);
  }
  const restored = [...expected].filter(([id, entry]) => !sameEntry(store[id], entry)).map(([id]) => id);
  const dropped = Object.keys(store).filter((id) => !expected.has(id));

  for (const id of dropped) delete store[id];
  for (const [id, entry] of expected) store[id] = entry;
  atomicSaveJson(FILE, store);

  // Read back rather than trust the write: this file is the sidecar's only view of the boundary,
  // and it is the app's last chance to notice the volume is not holding what it was handed.
  const persisted = JSON.parse(readFileSync(FILE, "utf-8")) as Store;
  const persistedIds = Object.keys(persisted);
  if (
    persistedIds.length !== expected.size ||
    persistedIds.some((id) => !expected.has(id) || !sameEntry(persisted[id], expected.get(id)))
  ) {
    throw new Error("internet-access policy did not persist as written");
  }

  if (restored.length > 0 || dropped.length > 0) {
    log.warn(
      { event: "internet_access_policy_reconciled", outcome: "policy_rebuilt_from_registry", restored, dropped },
      "internet-access mirror disagreed with the workspace registry — rebuilt from the registry",
    );
    return;
  }
  log.info(
    {
      event: "internet_access_policy_verified",
      outcome: "policy_matches_registry",
      disabled: [...expected.values()].filter((e) => e === false).length,
      restricted: [...expected.values()].filter(Array.isArray).length,
    },
    "internet-access mirror matches the workspace registry",
  );
}

// Sidecar-only: re-read the on-disk policy into memory, replacing it in place for the same
// globalSingleton-sharing reason as above. Only a successful read replaces the served state.
export function reloadInternetAccessPolicy(): void {
  let next: Store;
  try {
    next = JSON.parse(readFileSync(FILE, "utf-8")) as Store;
  } catch (err) {
    // ENOENT included: the app writes this file on every boot and the sidecar waits for it, so a
    // vanished or corrupt file is an anomaly — resetting to empty would re-enable every workspace.
    log.error(
      { event: "internet_access_policy_reload_failed", outcome: "policy_unchanged", err, filePath: FILE },
      "failed to reload internet-access policy — keeping last-known-good state",
    );
    return;
  }
  for (const k of Object.keys(store)) delete store[k];
  Object.assign(store, next);
}
