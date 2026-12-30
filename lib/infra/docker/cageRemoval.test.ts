// A container Docker cannot remove: the app gives up on it, so neither its slot nor the boot waits forever.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CAGE_REMOVE_TIMEOUT_MS } from "../limits";
import { removeCage, sweepCages } from "./cage";
import type { DockerResult, IDockerClient } from "./dockerClient";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const docker = {
  cmd: (command: string) =>
    command === "ps" ? Promise.resolve({ code: 0, stdout: "abc", stderr: "" }) : new Promise<DockerResult>(() => {}),
} as unknown as IDockerClient;

it("gives up on a removal that never answers", async () => {
  const removal = removeCage(docker, "stuck");
  const sweep = sweepCages(docker, "mcp-terminal", "volume");
  await vi.advanceTimersByTimeAsync(CAGE_REMOVE_TIMEOUT_MS);
  expect(await removal).toMatch(/did not answer/);
  expect(await sweep).toMatchObject({ failed: "remove", stderr: expect.stringMatching(/did not answer/) });
});
