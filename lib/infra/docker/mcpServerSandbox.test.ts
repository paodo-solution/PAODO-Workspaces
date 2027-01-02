import { describe, expect, it } from "vitest";
import { mcpServerCageArgs } from "./mcpServerSandbox";

const SPEC = {
  name: "paodo-mcp-1",
  image: "paodo-workspace",
  volume: "paodo_ws_workspaces",
  folder: "s1",
  seccompProfile: "/tmp/cage-seccomp.json",
};

// The isolation rests on these flags; the integration test checks what they do, where Docker is available.
describe("mcpServerCageArgs", () => {
  it("shows the code its own folder only, read-only, and isolates the rest", () => {
    const args = mcpServerCageArgs(SPEC);
    expect(args.filter((arg) => arg.startsWith("type="))).toEqual([
      "type=volume,source=paodo_ws_workspaces,target=/server,volume-subpath=.mcp-servers/s1,volume-nocopy,readonly",
    ]);
    const joined = args.join(" ");
    for (const flag of [
      "run --rm -i --name paodo-mcp-1",
      "--label com.paodo.managed=mcp-server",
      "--label com.paodo.volume=paodo_ws_workspaces",
      "--pull never",
      "--log-driver none",
      "--network none",
      "--read-only",
      "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
      "--user 1000:1000",
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--security-opt seccomp=/tmp/cage-seccomp.json",
      "--memory=256m",
      "--memory-swap=256m",
      "--cpus=0.5",
      "--pids-limit=128",
      "-w /server",
      "timeout -k 5 600 node --input-type=module -e",
    ]) {
      expect(joined).toContain(flag);
    }
  });

  it("joins its server's network when online, trusting the proxy before any of its code runs", () => {
    const joined = mcpServerCageArgs({ ...SPEC, egress: { network: "mcpnet_s1", env: { API_KEY: "p1" } } }).join(" ");
    expect(joined).toContain("--network mcpnet_s1 --read-only");
    expect(joined).not.toContain("--network none");
    expect(joined).toContain("-e API_KEY=p1");
    expect(joined).toMatch(/timeout -k 5 600 sh -c .*exec "\$@" sh node --input-type=module -e/);
  });

  it.each(["", "..", "../ws1", "a/b", ".mcp-servers"])("refuses to mount %j", (folder) => {
    expect(() => mcpServerCageArgs({ ...SPEC, folder })).toThrow(/refusing to mount/);
  });
});
