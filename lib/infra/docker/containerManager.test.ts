// Background processes come from one `ps` scan: every group the agent detached is listed, the reattach path
// rescans once after an app restart, and stop()/remove() clear the list.
import { describe, it, expect } from "vitest";
import { ContainerManager } from "./containerManager";
import type { IDockerClient, DockerResult } from "./dockerClient";

const OK: DockerResult = { stdout: "", stderr: "", code: 0 };

const PS = [
  "    1     0     1  1000 Ss       600 /sbin/docker-init -- sleep infinity",
  "    7     1     7  1000 S        600 sleep infinity",
  " 7001     1  7001  1000 S        120 npm run dev",
  "  175     1     8  1000 S         40 bash -c nohup python3 -m http.server 8765 > /tmp/s.log 2>&1 &",
  "  177   175     8  1000 S         40 python3 -m http.server 8765",
].join("\n");

// Records every exec() and answers the `ps` scan with `ps()` (null makes the scan fail).
function makeManager(ps: () => string | null = () => PS) {
  const execCalls: string[][] = [];
  const docker: IDockerClient = {
    cmd: async () => OK,
    build: async () => {},
    exec: async (_name, cmdArgs) => {
      execCalls.push(cmdArgs);
      if (cmdArgs[0] !== "ps") return OK;
      const out = ps();
      return out === null ? { stdout: "", stderr: "boom", code: 1 } : { stdout: out, stderr: "", code: 0 };
    },
  };
  const mgr = new ContainerManager(docker);
  mgr.ensure = async () => {};
  return { mgr, execCalls };
}

// Rehydration lives on BackgroundTaskManager (called from the reattach path); reached directly.
function rehydrate(mgr: ContainerManager, workspaceId: string): Promise<void> {
  return (mgr as unknown as { background: { rehydrate(id: string): Promise<void> } }).background.rehydrate(workspaceId);
}

const scans = (execCalls: string[][]) => execCalls.filter((c) => c[0] === "ps").length;

describe("ContainerManager background processes", () => {
  it("lists each group the agent detached once, named by its program", async () => {
    const { mgr } = makeManager();
    const live = await mgr.listBackgroundLive("ws1");
    expect(live.map((t) => [t.pgids, t.command])).toEqual([
      [[7001], "npm run dev"],
      [[8], "python3 -m http.server 8765"],
    ]);
    expect(mgr.listBackground("ws1")).toEqual(live);
  });

  it("keeps the last list when a scan fails", async () => {
    let ps: string | null = PS;
    const { mgr } = makeManager(() => ps);
    await mgr.listBackgroundLive("ws1");
    ps = null;
    expect(await mgr.listBackgroundLive("ws1")).toHaveLength(2);
    expect(mgr.listBackground("ws1")).toHaveLength(2);
  });

  it("clears the list on stop() and remove()", async () => {
    const { mgr } = makeManager();
    await mgr.listBackgroundLive("ws1");
    await mgr.stop("ws1");
    expect(mgr.listBackground("ws1")).toHaveLength(0);

    await mgr.listBackgroundLive("ws2");
    await mgr.remove("ws2");
    expect(mgr.listBackground("ws2")).toHaveLength(0);
  });

  // The UI reads the list the scans after each command and each reaper poll keep fresh, at no `ps` of its own.
  it("serves the UI from the last scan, scanning only once after an app restart", async () => {
    const { mgr, execCalls } = makeManager();
    expect(await mgr.listBackgroundKnown("ws1")).toHaveLength(2);
    expect(await mgr.listBackgroundKnown("ws1")).toHaveLength(2);
    expect(scans(execCalls)).toBe(1);
  });

  it("rescans once per workspace on reattach, and again after stop()", async () => {
    const { mgr, execCalls } = makeManager();
    await rehydrate(mgr, "ws1");
    await rehydrate(mgr, "ws1");
    expect(scans(execCalls)).toBe(1);
    expect(mgr.listBackground("ws1")).toHaveLength(2);

    await mgr.stop("ws1");
    await rehydrate(mgr, "ws1");
    expect(scans(execCalls)).toBe(2);
  });
});

describe("ContainerManager stop result", () => {
  function managerWithStop(result: DockerResult): ContainerManager {
    const docker: IDockerClient = {
      cmd: async (...args) => (args[0] === "stop" ? result : OK),
      build: async () => {},
      exec: async () => OK,
    };
    return new ContainerManager(docker);
  }

  it("rejects when Docker cannot stop a possibly running container", async () => {
    const manager = managerWithStop({ stdout: "", stderr: "Cannot connect to the Docker daemon", code: 1 });

    await expect(manager.stop("ws1")).rejects.toThrow("docker stop failed");
  });

  it("treats an absent container as already stopped", async () => {
    const manager = managerWithStop({ stdout: "", stderr: "No such container: ws_ws1", code: 1 });

    await expect(manager.stop("ws1")).resolves.toBeUndefined();
  });
});

describe("ContainerManager remove result", () => {
  function managerWithResults(results: Partial<Record<string, DockerResult>> = {}): {
    manager: ContainerManager;
    calls: string[][];
  } {
    const calls: string[][] = [];
    const docker: IDockerClient = {
      cmd: async (...args) => {
        calls.push(args);
        const key = args[0] === "network" ? `${args[0]} ${args[1]}` : args[0];
        return results[key] ?? OK;
      },
      build: async () => {},
      exec: async () => OK,
    };
    return { manager: new ContainerManager(docker), calls };
  }

  it("treats explicitly absent containers and networks as already removed", async () => {
    const missingContainer = { stdout: "", stderr: "No such container: ws_ws1", code: 1 };
    const { manager } = managerWithResults({
      stop: missingContainer,
      rm: missingContainer,
      "network rm": { stdout: "", stderr: "network wsnet_ws1 not found", code: 1 },
    });

    await expect(manager.remove("ws1")).resolves.toBeUndefined();
  });

  it.each([
    ["stop", "Cannot connect to the Docker daemon"],
    ["rm", "permission denied"],
    ["network rm", "network has active endpoints"],
  ])("rejects a real %s failure after still attempting the remaining cleanup", async (failedCommand, stderr) => {
    const { manager, calls } = managerWithResults({
      [failedCommand]: { stdout: "", stderr, code: 1 },
    });

    await expect(manager.remove("ws1")).rejects.toThrow("workspace Docker cleanup failed");
    expect(calls).toContainEqual(["stop", "ws_ws1"]);
    expect(calls).toContainEqual(["rm", "ws_ws1"]);
    expect(calls).toContainEqual(["network", "rm", "wsnet_ws1"]);
  });

  it("rejects a container restart once permanent removal has begun", async () => {
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => (releaseStop = resolve));
    const docker: IDockerClient = {
      cmd: async (...args) => {
        if (args[0] === "stop") await stopGate;
        return OK;
      },
      build: async () => {},
      exec: async () => OK,
    };
    const manager = new ContainerManager(docker);
    const remove = manager.remove("ws1");
    await new Promise((resolve) => setImmediate(resolve));

    await expect(manager.ensure("ws1", "/workspace/ws1")).rejects.toThrow("being permanently deleted");

    releaseStop();
    await expect(remove).resolves.toBeUndefined();
    await expect(manager.ensure("ws1", "/workspace/ws1")).rejects.toThrow("being permanently deleted");
  });
});
