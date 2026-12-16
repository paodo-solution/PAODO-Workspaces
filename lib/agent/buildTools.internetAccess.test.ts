// Pins the bound tool set: bash plus only the tools it cannot replace, and apt_install only with internet
// access. A model cannot call a tool it was never given, whatever a prompt injection asks.

import { describe, it, expect } from "vitest";
import { buildTools } from "./buildTools";
import type { AgentConfig } from "./interfaces";
import type { IContainerManager, IWorkspaceStore, IWorkspaceVersioning } from "../infra/interfaces";

const containers = {} as IContainerManager;
const store = { getWorkspace: () => undefined } as unknown as IWorkspaceStore;
const versioning = {} as IWorkspaceVersioning;

const baseConfig: AgentConfig = {
  provider: "anthropic",
  reasoningEffort: "low",
  model: "claude-haiku-4-5",
  apiKey: "sk-ant-test",
  anthropicCacheTtl1h: false,
  internetAccess: true,
  silenceTimeoutMs: 60_000,
  maxTimeoutMs: 30 * 60_000,
  skillInputMaxRetries: 2,
  skillOutputMaxRetries: 2,
  skillNeedsInputMaxRounds: 2,
};

// What a workspace with no graph edge and no drive gets whatever its network setting.
const ALWAYS_ON = ["compact_context", "execute_command", "workspace_history"];

function boundTools(internetAccess: boolean): string[] {
  const { toolMap } = buildTools(
    "ws1",
    "/tmp/ws1",
    { ...baseConfig, internetAccess },
    { containers, store, versioning },
  );
  return Object.keys(toolMap).sort();
}

describe("buildTools — bound tool set", () => {
  it("binds bash, the tools it cannot replace, and apt_install when internet access is on", () => {
    expect(boundTools(true)).toEqual([...ALWAYS_ON, "apt_install"].sort());
  });

  it("drops apt_install entirely when internet access is off", () => {
    expect(boundTools(false)).toEqual(ALWAYS_ON);
  });

  it("binds none of the retired file, search, web, task-stop or todo tools", () => {
    const retired = [
      "file_read",
      "file_write",
      "file_edit",
      "glob",
      "list_directory",
      "http_get",
      "stop_task",
      "todo_write",
    ];
    for (const name of retired) expect(boundTools(true)).not.toContain(name);
  });
});
