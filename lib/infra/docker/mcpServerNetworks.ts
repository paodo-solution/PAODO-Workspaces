// One internal Docker network per online MCP server, with the credential proxy as its only other member. Created
// at the first cage that needs it, and reclaimed once unused: Docker only has a few dozen to give.
import { createLogger } from "../logger";
import type { IDockerClient } from "./dockerClient";
import { mcpNetworkName, serverIdFromMcpNetworkName } from "./naming";
import { connectProxy, CREDENTIAL_PROXY_CONTAINER } from "./proxyNetworkManager";
import { SEALED_FORMAT, SEALED_NETWORK_ARGS } from "./sealedNetwork";

const log = createLogger("mcpServerNetworks");

const MANAGED_LABEL = "com.paodo.managed=mcp-server-network";
const DEFAULT_GRACE_MS = 20 * 60 * 1000;
const INSPECT_FORMAT = `${SEALED_FORMAT} {{range .IPAM.Config}}{{.Subnet}},{{end}} {{range .Containers}}{{.Name}},{{end}}`;

export interface JoinedNetwork {
  network: string;
  /** Its IPv4 range, which the cage's proxy identity is bound to. */
  subnet: string;
  release(): void;
}

export class McpServerNetworks {
  private readonly users = new Map<string, number>();
  /** When each network was last left, or first seen unused after a restart. */
  private readonly idleSince = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly docker: IDockerClient) {}

  /** Ready for a cage: it exists and the proxy is on it. Rejects otherwise. */
  join(serverId: string): Promise<JoinedNetwork> {
    return this.exclusive(serverId, async () => {
      const network = mcpNetworkName(serverId);
      const subnet = await this.ensure(serverId, network);
      this.users.set(serverId, (this.users.get(serverId) ?? 0) + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const left = (this.users.get(serverId) ?? 1) - 1;
        if (left > 0) this.users.set(serverId, left);
        else this.users.delete(serverId);
        this.idleSince.set(serverId, Date.now());
      };
      return { network, subnet, release };
    });
  }

  /** Removes the networks unused for `graceMs`. One that fails is tried again at the next sweep. */
  async sweep(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    const ls = await this.docker.cmd("network", "ls", "--filter", `label=${MANAGED_LABEL}`, "--format", "{{.Name}}");
    if (ls.code !== 0) {
      log.warn({ event: "mcp_network_sweep_failed", stderr: ls.stderr }, "could not list MCP server networks");
      return;
    }
    for (const name of ls.stdout.split("\n")) {
      const serverId = serverIdFromMcpNetworkName(name.trim());
      if (serverId === null) continue;
      const since = this.idleSince.get(serverId) ?? Date.now();
      this.idleSince.set(serverId, since);
      if (Date.now() - since >= graceMs) await this.remove(serverId);
    }
  }

  /** Removes one network unless a cage is on it. Never rejects: the sweep takes what is left. */
  remove(serverId: string): Promise<void> {
    return this.exclusive(serverId, async () => {
      if (this.users.has(serverId)) return;
      const network = mcpNetworkName(serverId);
      const rm = await this.drop(network);
      if (rm.code === 0 || /no such network|not found/i.test(rm.stderr)) this.idleSince.delete(serverId);
      else log.warn({ event: "mcp_network_remove_failed", serverId, stderr: rm.stderr }, "network not removed");
    });
  }

  private async drop(network: string) {
    await this.docker.cmd("network", "disconnect", "-f", network, CREDENTIAL_PROXY_CONTAINER);
    return this.docker.cmd("network", "rm", network);
  }

  private async ensure(serverId: string, network: string): Promise<string> {
    let found = await this.inspect(network);
    // Made before networks were sealed, so no cage of this app is on it: every join comes through here.
    if (found && !found.sealed) {
      const rm = await this.drop(network);
      if (rm.code !== 0) throw new Error(`docker network rm failed while sealing it: ${rm.stderr}`);
      found = null;
    }
    if (!found) {
      const labels = ["--label", MANAGED_LABEL, "--label", `com.paodo.mcp-server-id=${serverId}`];
      const made = await this.docker.cmd("network", "create", ...SEALED_NETWORK_ARGS, ...labels, network);
      if (made.code !== 0) throw new Error(`docker network create failed: ${made.stderr}`);
      found = await this.inspect(network);
    }
    // Not sealed would be a way around the proxy.
    if (!found?.sealed || !found.subnet) throw new Error(`${network} is not a sealed IPv4 network`);
    if (!found.hasProxy) {
      const refused = await connectProxy(this.docker, network);
      if (refused !== null) throw new Error(`the credential proxy could not join ${network}: ${refused}`);
    }
    return found.subnet;
  }

  private async inspect(network: string) {
    const r = await this.docker.cmd("network", "inspect", network, "--format", INSPECT_FORMAT);
    if (r.code !== 0) return null;
    const [sealed, subnets = "", containers = ""] = r.stdout.split(" ");
    return {
      sealed: sealed === "true",
      subnet: subnets.split(",").find((subnet) => /^[0-9.]+\/\d+$/.test(subnet)),
      hasProxy: containers.split(",").includes(CREDENTIAL_PROXY_CONTAINER),
    };
  }

  /** One operation at a time per server, so a sweep never removes the network a cage is about to join. */
  private exclusive<T>(serverId: string, task: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(serverId) ?? Promise.resolve()).then(task);
    const settled = run.catch(() => {});
    this.locks.set(serverId, settled);
    void settled.then(() => {
      if (this.locks.get(serverId) === settled) this.locks.delete(serverId);
    });
    return run;
  }
}
