import { describe, expect, it } from "vitest";
import {
  APP_PIDS_LIMIT,
  DEFAULT_APP_CPUS,
  DEFAULT_APP_MEMORY_LIMIT,
  DEFAULT_MAX_CONCURRENT_SCRIPTS,
  DEFAULT_WORKSPACE_CPUS,
  DEFAULT_WORKSPACE_MEMORY_LIMIT,
  DEFAULT_WORKSPACE_PIDS_LIMIT,
  MCP_SERVERS_PER_SCRIPT,
  readCapacityProfile,
  retiredCapacitySettings,
} from "./capacityProfile";

describe("capacity profile", () => {
  it("has one conservative default profile", () => {
    expect(readCapacityProfile({})).toEqual({
      appMemoryLimit: DEFAULT_APP_MEMORY_LIMIT,
      appCpus: DEFAULT_APP_CPUS,
      appPidsLimit: APP_PIDS_LIMIT,
      workspaceMemoryLimit: DEFAULT_WORKSPACE_MEMORY_LIMIT,
      workspaceCpus: DEFAULT_WORKSPACE_CPUS,
      workspacePidsLimit: DEFAULT_WORKSPACE_PIDS_LIMIT,
      maxConcurrentScripts: DEFAULT_MAX_CONCURRENT_SCRIPTS,
      maxConcurrentMcpServers: DEFAULT_MAX_CONCURRENT_SCRIPTS * MCP_SERVERS_PER_SCRIPT,
    });
  });

  it("reads only the essential operator knobs and ignores blank overrides", () => {
    expect(
      readCapacityProfile({
        APP_MEMORY_LIMIT: "3g",
        APP_CPUS: "1.5",
        CONTAINER_MEMORY: "768m",
        CONTAINER_CPUS: "0.75",
        CONTAINER_PIDS_LIMIT: "256",
        MAX_CONCURRENT_SCRIPTS: "4",
      }),
    ).toEqual({
      appMemoryLimit: "3g",
      appCpus: "1.5",
      appPidsLimit: APP_PIDS_LIMIT,
      workspaceMemoryLimit: "768m",
      workspaceCpus: "0.75",
      workspacePidsLimit: "256",
      maxConcurrentScripts: 4,
      maxConcurrentMcpServers: 4 * MCP_SERVERS_PER_SCRIPT,
    });

    expect(readCapacityProfile({ APP_MEMORY_LIMIT: "  " }).appMemoryLimit).toBe(DEFAULT_APP_MEMORY_LIMIT);
  });

  it("never lets a bad count disable the scripts", () => {
    for (const value of ["", "0", "-2", "1.5", "lots"]) {
      expect(readCapacityProfile({ MAX_CONCURRENT_SCRIPTS: value }).maxConcurrentScripts).toBe(
        DEFAULT_MAX_CONCURRENT_SCRIPTS,
      );
    }
  });

  it("names the retired settings an environment still carries", () => {
    expect(retiredCapacitySettings({ MAX_CONCURRENT_SCRIPTS: "8" })).toEqual([]);
    expect(retiredCapacitySettings({ MCP_SERVER_MAX_CONCURRENT: "12", DRIVE_TERMINAL_MAX_CONCURRENT: " " })).toEqual([
      "MCP_SERVER_MAX_CONCURRENT",
    ]);
  });
});
