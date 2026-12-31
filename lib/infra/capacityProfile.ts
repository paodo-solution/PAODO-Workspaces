export const DEFAULT_APP_MEMORY_LIMIT = "2g";
export const DEFAULT_APP_CPUS = "2.0";
export const DEFAULT_WORKSPACE_MEMORY_LIMIT = "1g";
export const DEFAULT_WORKSPACE_CPUS = "1.0";
export const DEFAULT_WORKSPACE_PIDS_LIMIT = "512";
export const APP_PIDS_LIMIT = 1024;
/** 16 drive_terminal cages × 256MB each: 4GB at worst, so a smaller host lowers it. */
export const DEFAULT_DRIVE_TERMINAL_MAX_CONCURRENT = 16;

/** Three per MCP terminal, as a script keeps each server it calls. About 30MB each at rest; 3GB at worst for 12. */
export const DEFAULT_MCP_SERVER_MAX_CONCURRENT = 12;

/** What a 1-core, 6GB server sustains with 10 agents at work; 1GB at worst, beside the servers they call. */
export const DEFAULT_MCP_TERMINAL_MAX_CONCURRENT = 4;

export interface CapacityProfile {
  appMemoryLimit: string;
  appCpus: string;
  appPidsLimit: number;
  workspaceMemoryLimit: string;
  workspaceCpus: string;
  workspacePidsLimit: string;
  /** drive_terminal cages running at once across the app; past it a call waits, then fails. */
  driveTerminalMaxConcurrent: number;
  /** MCP server cages running at once across the app; past it a call waits, then fails. */
  mcpServerMaxConcurrent: number;
  /** MCP terminals running at once across the app, each with its script. */
  mcpTerminalMaxConcurrent: number;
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
  return {
    appMemoryLimit: configured(env.APP_MEMORY_LIMIT, DEFAULT_APP_MEMORY_LIMIT),
    appCpus: configured(env.APP_CPUS, DEFAULT_APP_CPUS),
    appPidsLimit: APP_PIDS_LIMIT,
    workspaceMemoryLimit: configured(env.CONTAINER_MEMORY, DEFAULT_WORKSPACE_MEMORY_LIMIT),
    workspaceCpus: configured(env.CONTAINER_CPUS, DEFAULT_WORKSPACE_CPUS),
    workspacePidsLimit: configured(env.CONTAINER_PIDS_LIMIT, DEFAULT_WORKSPACE_PIDS_LIMIT),
    driveTerminalMaxConcurrent: configuredCount(
      env.DRIVE_TERMINAL_MAX_CONCURRENT,
      DEFAULT_DRIVE_TERMINAL_MAX_CONCURRENT,
    ),
    mcpServerMaxConcurrent: configuredCount(env.MCP_SERVER_MAX_CONCURRENT, DEFAULT_MCP_SERVER_MAX_CONCURRENT),
    mcpTerminalMaxConcurrent: configuredCount(env.MCP_TERMINAL_MAX_CONCURRENT, DEFAULT_MCP_TERMINAL_MAX_CONCURRENT),
  };
}

export const capacityProfile = readCapacityProfile();
