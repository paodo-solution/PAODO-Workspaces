// Production composition for McpTerminalSandbox. It never shares places with the MCP servers: a terminal keeps
// its place while its calls wait for theirs, so one counter could leave them waiting for each other.
import { globalSingleton } from "../globalSingleton";
import { workspaceDir } from "../paths";
import { checkFreeSpace, RESERVED_FREE_BYTES } from "../storage/diskSpace";
import { defaultScriptSlots } from "../defaultScriptSlots";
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
      slots: defaultScriptSlots,
      seccompProfile: driveCageSeccompPath,
      hasDiskRoom: async (id) => (await checkFreeSpace(workspaceDir(id), 0, RESERVED_FREE_BYTES)).ok,
    }),
);
