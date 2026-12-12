// Production composition for DriveSandbox. One instance on `global`, so the custom server and every Next
// route bundle count cages against the same ceiling.
import { globalSingleton } from "../globalSingleton";
import { capacityProfile } from "../capacityProfile";
import { DockerClient } from "./dockerClient";
import { CONTAINER_IMAGE, workspacesVolume } from "./containerManager";
import { CageSlots, DriveSandbox } from "./driveSandbox";

export const defaultDriveSandbox = globalSingleton(
  "driveSandbox",
  () =>
    new DriveSandbox(new DockerClient(), {
      image: CONTAINER_IMAGE,
      volume: workspacesVolume,
      slots: new CageSlots(capacityProfile.driveTerminalMaxConcurrent),
    }),
);
