// Production composition for DriveSandbox. One instance on `global`, so the custom server and every Next
// route bundle count cages against the same ceiling.
import { globalSingleton } from "../globalSingleton";
import { capacityProfile } from "../capacityProfile";
import { DockerClient } from "./dockerClient";
import { CONTAINER_IMAGE, workspacesVolume } from "./containerManager";
import { CageSlots } from "./cage";
import { DriveSandbox } from "./driveSandbox";
import { driveCageSeccompPath } from "./driveCageSeccomp";
import { checkFreeSpace, RESERVED_FREE_BYTES } from "../storage/diskSpace";
import { driveContentDir } from "@/lib/drives/store";

export const defaultDriveSandbox = globalSingleton(
  "driveSandbox",
  () =>
    new DriveSandbox(new DockerClient(), {
      image: CONTAINER_IMAGE,
      volume: workspacesVolume,
      slots: new CageSlots(capacityProfile.driveTerminalMaxConcurrent),
      seccompProfile: driveCageSeccompPath,
      hasDiskRoom: async (driveId) => (await checkFreeSpace(driveContentDir(driveId), 0, RESERVED_FREE_BYTES)).ok,
    }),
);
