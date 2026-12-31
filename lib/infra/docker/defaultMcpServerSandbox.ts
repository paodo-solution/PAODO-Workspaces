// Production composition for McpServerSandbox. One instance on `global`, so every route bundle counts cages
// against the same ceiling.
import { capacityProfile } from "../capacityProfile";
import { globalSingleton } from "../globalSingleton";
import { accessOf, getMcpServer } from "../../mcpServers/store";
import { MCP_SERVER_MAX_LIFETIME_S, MCP_SERVER_TERM_GRACE_S } from "../limits";
import { CageSlots } from "./cage";
import { buildMcpServerEnv } from "./containerCredentials";
import { CONTAINER_IMAGE, workspacesVolume } from "./containerManager";
import { DockerClient } from "./dockerClient";
import { driveCageSeccompPath } from "./driveCageSeccomp";
import { McpServerNetworks } from "./mcpServerNetworks";
import { McpServerSandbox, type McpServerEgress } from "./mcpServerSandbox";

export const defaultMcpServerNetworks = globalSingleton(
  "mcpServerNetworks",
  () => new McpServerNetworks(new DockerClient()),
);

// The registry decides, read at every cage; the proxy enforces the same settings from its own mirror.
async function connect(serverId: string): Promise<McpServerEgress | null> {
  const server = getMcpServer(serverId);
  if (!server || !accessOf(server).internetAccess) return null;
  const { network, subnet, release } = await defaultMcpServerNetworks.join(serverId);
  try {
    const lifetimeMs = (MCP_SERVER_MAX_LIFETIME_S + MCP_SERVER_TERM_GRACE_S + 60) * 1000;
    return { network, env: buildMcpServerEnv(serverId, subnet, Date.now() + lifetimeMs), release };
  } catch (err) {
    release();
    throw err;
  }
}

export const defaultMcpServerSandbox = globalSingleton(
  "mcpServerSandbox",
  () =>
    new McpServerSandbox(new DockerClient(), {
      image: CONTAINER_IMAGE,
      volume: workspacesVolume,
      slots: new CageSlots(capacityProfile.mcpServerMaxConcurrent),
      seccompProfile: driveCageSeccompPath,
      connect,
    }),
);
