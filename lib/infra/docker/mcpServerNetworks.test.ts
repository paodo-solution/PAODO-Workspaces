import { describe, expect, it } from "vitest";
import type { IDockerClient } from "./dockerClient";
import { McpServerNetworks } from "./mcpServerNetworks";

// A daemon that only knows networks, and remembers what it was asked.
function fakeDocker(sealed = true) {
  const networks = new Map<string, Set<string>>();
  const log: string[] = [];
  const willSeal = sealed;
  let refuseProxy = false;
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const cmd = async (...args: string[]) => {
    const [, verb] = args;
    log.push(verb);
    if (verb === "ls") return ok([...networks.keys()].join("\n"));
    if (verb === "create") {
      sealed = willSeal && args.includes("com.docker.network.bridge.gateway_mode_ipv4=isolated");
      return networks.set(args.at(-1)!, new Set()) && ok();
    }
    const name = args.find((arg) => arg.startsWith("mcpnet_"))!;
    const members = networks.get(name);
    if (!members) return { code: 1, stdout: "", stderr: `network ${name} not found` };
    if (verb === "inspect") return ok(`${sealed} fd00::/64,172.20.0.0/16, ${[...members].map((m) => `${m},`)}`);
    if (verb === "connect" && refuseProxy) return { code: 1, stdout: "", stderr: "no such container" };
    if (verb === "connect") members.add(args.at(-1)!);
    if (verb === "disconnect") members.delete(args.at(-1)!);
    if (verb === "rm") networks.delete(name);
    return ok();
  };
  return {
    docker: { cmd } as unknown as IDockerClient,
    networks,
    log,
    loseProxy: () => (refuseProxy = true),
    unseal: () => (sealed = false),
  };
}

describe("McpServerNetworks", () => {
  it("creates the network once, with the proxy on it, and gives its IPv4 range", async () => {
    const { docker, networks, log } = fakeDocker();
    const nets = new McpServerNetworks(docker);
    const joined = await Promise.all([nets.join("s1"), nets.join("s1")]);
    expect(joined.map(({ network, subnet }) => [network, subnet])).toEqual([
      ["mcpnet_s1", "172.20.0.0/16"],
      ["mcpnet_s1", "172.20.0.0/16"],
    ]);
    expect([...networks.get("mcpnet_s1")!]).toHaveLength(1);
    expect(log.filter((verb) => verb === "create" || verb === "connect")).toEqual(["create", "connect"]);
  });

  it("refuses a network with a way out, or without the proxy", async () => {
    await expect(new McpServerNetworks(fakeDocker(false).docker).join("s1")).rejects.toThrow(/not a sealed/);
    const { docker, loseProxy } = fakeDocker();
    loseProxy();
    await expect(new McpServerNetworks(docker).join("s1")).rejects.toThrow(/could not join/);
  });

  it("rebuilds a network made before networks were sealed, once", async () => {
    const { docker, log, unseal } = fakeDocker();
    (await new McpServerNetworks(docker).join("s1")).release();
    unseal();
    log.length = 0;
    const nets = new McpServerNetworks(docker);
    await nets.join("s1");
    await nets.join("s1");
    expect(log.filter((verb) => verb !== "inspect")).toEqual(["disconnect", "rm", "create", "connect"]);
  });

  it("reclaims a network once its last cage has left it for long enough", async () => {
    const { docker, networks } = fakeDocker();
    const nets = new McpServerNetworks(docker);
    const [one, two] = [await nets.join("s1"), await nets.join("s1")];
    one.release();
    one.release();
    await nets.sweep(0);
    await nets.remove("s1");
    expect(networks.size).toBe(1);
    two.release();
    await nets.sweep(60_000);
    expect(networks.size).toBe(1);
    await nets.sweep(0);
    expect(networks.size).toBe(0);
  });

  it("waits a full grace for a network found after a restart", async () => {
    const { docker, networks } = fakeDocker();
    (await new McpServerNetworks(docker).join("s1")).release();
    const restarted = new McpServerNetworks(docker);
    await restarted.sweep(60_000);
    expect(networks.size).toBe(1);
  });
});
