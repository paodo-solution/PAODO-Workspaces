import { afterEach, describe, expect, it, vi } from "vitest";
import { ContainerManager } from "./containerManager";
import type { DockerResult, IDockerClient } from "./dockerClient";
import { dockerVersionProblem } from "./engineVersion";

describe("dockerVersionProblem", () => {
  it("accepts 28 and newer, whatever follows the number", () => {
    for (const version of ["28.0.0", "29.10.2\n", "28.1.1-rc.1", "v30.0", "100.0.0"]) {
      expect(dockerVersionProblem(version)).toBeNull();
    }
  });

  it("refuses an older engine, and says what to do", () => {
    expect(dockerVersionProblem("27.5.1")).toBe(
      "PAODO needs Docker Engine 28 or newer; this server runs 27.5.1. Update Docker, then start PAODO again.",
    );
    expect(dockerVersionProblem("9.0.0")).toContain("runs 9.0.0");
  });

  it("does not judge a version it cannot read", () => {
    for (const version of ["", "dev", "<no value>"]) expect(dockerVersionProblem(version)).toBeUndefined();
  });
});

describe("assertDockerAvailable", () => {
  afterEach(() => vi.restoreAllMocks());

  // Whether startup went on to the workspace image, the step right after the version check.
  async function start(info: DockerResult) {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const calls: string[] = [];
    const docker: IDockerClient = {
      cmd: async (...args) => {
        calls.push(args[0]);
        return args[0] === "info" ? info : { stdout: "", stderr: "", code: 0 };
      },
      exec: async () => ({ stdout: "", stderr: "", code: 0 }),
      build: async () => {},
    };
    const outcome = await new ContainerManager(docker).assertDockerAvailable().then(
      () => "started",
      (err: Error) => err.message,
    );
    return { outcome, reachedImage: calls.length > 1 };
  }

  it("starts on a recent engine, and on one whose version is unreadable", async () => {
    for (const stdout of ["29.10.2", "dev"]) {
      expect(await start({ stdout, stderr: "", code: 0 })).toEqual({ outcome: "started", reachedImage: true });
    }
  });

  it("stops before doing anything on an old engine, or without Docker", async () => {
    const stopped = { outcome: "exit 1", reachedImage: false };
    expect(await start({ stdout: "27.5.1", stderr: "", code: 0 })).toEqual(stopped);
    expect(await start({ stdout: "", stderr: "Cannot connect", code: 1 })).toEqual(stopped);
  });
});
