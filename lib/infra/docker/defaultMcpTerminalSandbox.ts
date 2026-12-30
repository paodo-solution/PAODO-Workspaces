// Production composition for McpTerminalSandbox. Its slots are its own: a terminal keeps one while its calls wait
// for an MCP server's, so sharing a counter could leave them waiting for each other.
import { capacityProfile } from "../capacityProfile";
import { globalSingleton } from "../globalSingleton";
import { workspaceDir } from "../paths";
import { checkFreeSpace, RESERVED_FREE_BYTES } from "../storage/diskSpace";
import { CageSlots } from "./cage";
import { CONTAINER_IMAGE, workspacesVolume } from "./containerManager";
import { DockerClient } from "./dockerClient";
import { driveCageSeccompPath } from "./driveCageSeccomp";
import { McpTerminalSandbox } from "./mcpTerminalSandbox";

export const defaultMcpTerminalSandbox = globalSingleton(
  "mcpTerminalSandbox",
  () =>
    new McpTerminalSandbox(new DockerClient(), {
      image: CONTAINER_IMAGE,
      volume: workspacesVolume,
      slots: new CageSlots(capacityProfile.mcpTerminalMaxConcurrent),
      seccompProfile: driveCageSeccompPath,
      hasDiskRoom: async (id) => (await checkFreeSpace(workspaceDir(id), 0, RESERVED_FREE_BYTES)).ok,
    }),
);
