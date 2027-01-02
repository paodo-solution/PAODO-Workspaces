export const DEFAULT_APP_MEMORY_LIMIT = "2g";
/** No ceiling: the app has priority over the containers instead (cpu_shares in docker-compose.yml). */
export const DEFAULT_APP_CPUS = "0";
export const DEFAULT_WORKSPACE_MEMORY_LIMIT = "1g";
export const DEFAULT_WORKSPACE_CPUS = "1.0";
export const DEFAULT_WORKSPACE_PIDS_LIMIT = "512";
export const APP_PIDS_LIMIT = 1024;
/** Measured with 10 agents at work on a 1-core, 6GB server; 2GB at worst, beside the MCP servers they call. */
export const DEFAULT_MAX_CONCURRENT_SCRIPTS = 8;

/** A script keeps each MCP server it calls. About 30MB each at rest. */
export const MCP_SERVERS_PER_SCRIPT = 3;

/** Replaced by MAX_CONCURRENT_SCRIPTS; still in an `.env`, they do nothing. */
const RETIRED_SETTINGS = [
  "DRIVE_TERMINAL_MAX_CONCURRENT",
  "MCP_TERMINAL_MAX_CONCURRENT",
  "MCP_SERVER_MAX_CONCURRENT",
] as const;

export interface CapacityProfile {
  appMemoryLimit: string;
  appCpus: string;
  appPidsLimit: number;
  workspaceMemoryLimit: string;
  workspaceCpus: string;
  workspacePidsLimit: string;
  /** Scripts running at once across the app, MCP and drive terminals together; past it a call waits, then fails. */
  maxConcurrentScripts: number;
  /** MCP server cages running at once across the app; follows from the scripts. */
  maxConcurrentMcpServers: number;
}

const configured = (value: string | undefined, fallback: string): string => value?.trim() || fallback;

/** A positive integer, or the fallback: a blank, zero or malformed value never disables the cages. */
function configuredCount(value: string | undefined, fallback: number): number {
  const parsed = Number(value?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

type CapacityEnvironment = Record<string, string | undefined>;

// The small, host-dependent resource profile used for experiments and production guardrails.
// Agent concurrency is owned by executionCapacity; this profile describes Docker resource walls.
export function readCapacityProfile(env: CapacityEnvironment = process.env): CapacityProfile {
  const maxConcurrentScripts = configuredCount(env.MAX_CONCURRENT_SCRIPTS, DEFAULT_MAX_CONCURRENT_SCRIPTS);
  return {
    appMemoryLimit: configured(env.APP_MEMORY_LIMIT, DEFAULT_APP_MEMORY_LIMIT),
    appCpus: configured(env.APP_CPUS, DEFAULT_APP_CPUS),
    appPidsLimit: APP_PIDS_LIMIT,
    workspaceMemoryLimit: configured(env.CONTAINER_MEMORY, DEFAULT_WORKSPACE_MEMORY_LIMIT),
    workspaceCpus: configured(env.CONTAINER_CPUS, DEFAULT_WORKSPACE_CPUS),
    workspacePidsLimit: configured(env.CONTAINER_PIDS_LIMIT, DEFAULT_WORKSPACE_PIDS_LIMIT),
    maxConcurrentScripts,
    maxConcurrentMcpServers: maxConcurrentScripts * MCP_SERVERS_PER_SCRIPT,
  };
}

/** The retired settings this environment still carries, for a warning at startup. */
export function retiredCapacitySettings(env: CapacityEnvironment = process.env): string[] {
  return RETIRED_SETTINGS.filter((name) => env[name]?.trim());
}

export const capacityProfile = readCapacityProfile();
