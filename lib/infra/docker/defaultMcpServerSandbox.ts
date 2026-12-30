// Production composition for McpServerSandbox. One instance on `global`, so every route bundle counts cages
// against the same ceiling.
import { capacityProfile } from "../capacityProfile";
import { globalSingleton } from "../globalSingleton";
import { CageSlots } from "./cage";
import { CONTAINER_IMAGE, workspacesVolume } from "./containerManager";
import { DockerClient } from "./dockerClient";
import { driveCageSeccompPath } from "./driveCageSeccomp";
import { McpServerSandbox } from "./mcpServerSandbox";

export const defaultMcpServerSandbox = globalSingleton(
  "mcpServerSandbox",
  () =>
    new McpServerSandbox(new DockerClient(), {
      image: CONTAINER_IMAGE,
      volume: workspacesVolume,
      slots: new CageSlots(capacityProfile.mcpServerMaxConcurrent),
      seccompProfile: driveCageSeccompPath,
    }),
);
