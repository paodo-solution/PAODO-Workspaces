import { describe, expect, it } from "vitest";
import { mcpTerminalCageArgs } from "./mcpTerminalSandbox";

const SPEC = {
  name: "paodo-mcp-terminal-1",
  image: "paodo-workspace",
  volume: "paodo_ws_workspaces",
  workspaceId: "ws1",
  seccompProfile: "/tmp/cage-seccomp.json",
};

describe("mcpTerminalCageArgs", () => {
  it("mounts the workspace alone: no server file, no network", () => {
    const args = mcpTerminalCageArgs(SPEC);
    expect(args.filter((arg) => arg.startsWith("type="))).toEqual([
      "type=volume,source=paodo_ws_workspaces,target=/workspace,volume-subpath=ws1,volume-nocopy",
    ]);
    const joined = args.join(" ");
    for (const flag of [
      "run --rm -i --name paodo-mcp-terminal-1",
      "--label com.paodo.managed=mcp-terminal",
      "--network none",
      "--read-only",
      "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
      "--tmpfs /mcp:rw,nosuid,nodev,noexec,uid=1000,mode=755,size=16m",
      "--user 1000:1000",
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--security-opt seccomp=/tmp/cage-seccomp.json",
      "--memory=256m",
      "--cpus=0.5",
      "--pids-limit=128",
      "-w /mcp",
      "timeout -k 5 300 node --input-type=module -e",
    ]) {
      expect(joined).toContain(flag);
    }
  });

  it.each(["", "..", "ws1/x", ".mcp-servers"])("refuses to mount %j", (workspaceId) => {
    expect(() => mcpTerminalCageArgs({ ...SPEC, workspaceId })).toThrow(/refusing to mount/);
  });
});
