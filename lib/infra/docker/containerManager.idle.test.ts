// Kept warm while a run is active or a detached process group is alive, each group capped at 24h. The idle
// timer is anchored to run start/end, not per exec, so it can never fire mid-run.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ContainerManager } from "./containerManager";
import type { IDockerClient, DockerResult } from "./dockerClient";

const OK: DockerResult = { stdout: "", stderr: "", code: 0 };
const IDLE_MS = 2 * 60 * 1000; // idle window
const POLL_MS = 60 * 1000; // task-liveness poll
const MAX_MS = 24 * 60 * 60 * 1000; // per-task hard cap

// One detached `ps` row: a group leader adopted by PID 1, run by the agent's uid.
function psRow(pgid: number, ageSec: number, command: string): string {
  return `${pgid} 1 ${pgid} 1000 S ${ageSec} ${command}`;
}

// `scan` returns what `ps` reports (a test can change it between polls). cmdCalls records
// docker.cmd (stop lives here); execScripts records in-container scripts (the scan and any kills).
function makeManager(scan: () => string) {
  const cmdCalls: string[][] = [];
  const execScripts: string[] = [];
  const docker: IDockerClient = {
    cmd: async (...args) => {
      cmdCalls.push(args);
      return OK;
    },
    build: async () => {},
    exec: async (_name, cmdArgs) => {
      const script = cmdArgs.join(" ");
      execScripts.push(script);
      if (cmdArgs[0] === "ps") return { stdout: scan(), stderr: "", code: 0 };
      return OK;
    },
  };
  const mgr = new ContainerManager(docker);
  mgr.ensure = async () => {};
  return { mgr, cmdCalls, execScripts };
}

const stopped = (cmdCalls: string[][]) => cmdCalls.some((c) => c[0] === "stop");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-01T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("task-aware idle reaping", () => {
  it("stops the container after the base window once a run ends with no live task", async () => {
    const { mgr, cmdCalls } = makeManager(() => "");
    mgr.noteRunStart("ws1");
    mgr.noteRunEnd("ws1");
    await vi.advanceTimersByTimeAsync(0); // let the reaper's reconcile arm its timer

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(stopped(cmdCalls)).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(cmdCalls).toContainEqual(["stop", "ws_ws1"]);
  });

  it("never stops while a run is still active, however long it runs", async () => {
    const { mgr, cmdCalls } = makeManager(() => "");
    mgr.noteRunStart("ws1");
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5);
    expect(stopped(cmdCalls)).toBe(false);
  });

  it("nested runs keep it warm until the last one ends", async () => {
    const { mgr, cmdCalls } = makeManager(() => "");
    mgr.noteRunStart("ws1");
    mgr.noteRunStart("ws1"); // an external_agent sub-run on the same workspace
    mgr.noteRunEnd("ws1");
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    expect(stopped(cmdCalls)).toBe(false); // one run still active

    mgr.noteRunEnd("ws1");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(stopped(cmdCalls)).toBe(true);
  });

  it("keeps a container with a live task warm, then idles once the task exits", async () => {
    let scan = psRow(7001, 60, "npm run dev");
    const { mgr, cmdCalls } = makeManager(() => scan);

    mgr.noteRunStart("ws1");
    mgr.noteRunEnd("ws1");
    await vi.advanceTimersByTimeAsync(0);

    // While the task is alive the reaper polls but never stops — well past the base idle window.
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    expect(stopped(cmdCalls)).toBe(false);

    // Task exits: the next poll finds nothing live and arms the base idle window.
    scan = "";
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(stopped(cmdCalls)).toBe(false);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(cmdCalls).toContainEqual(["stop", "ws_ws1"]);
  });

  // The run-end scan can come too soon to adopt a server the agent just left running with `&`.
  it("rescans before stopping, so a process detached at the end of a run keeps the container warm", async () => {
    let scan = "";
    const { mgr, cmdCalls } = makeManager(() => scan);
    mgr.noteRunStart("ws1");
    mgr.noteRunEnd("ws1");
    await vi.advanceTimersByTimeAsync(0);

    scan = psRow(175, 120, "python3 server.py");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(stopped(cmdCalls)).toBe(false);
    expect(mgr.listBackground("ws1").map((t) => t.command)).toEqual(["python3 server.py"]);

    scan = "";
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(cmdCalls).toContainEqual(["stop", "ws_ws1"]);
  });
});

describe("per-group 24h cap", () => {
  it("group-kills a group past its cap and drops it from the list", async () => {
    const { mgr, execScripts } = makeManager(() => psRow(9100, MAX_MS / 1000 + 1, "python3 -m http.server"));

    const survivors = await mgr.reconcileBackgroundTasks("ws1");
    expect(survivors).toHaveLength(0);
    expect(execScripts.some((s) => s.includes("kill -KILL -9100"))).toBe(true);
    expect(mgr.listBackground("ws1")).toHaveLength(0);
  });

  it("keeps a group still within its cap", async () => {
    const { mgr, execScripts } = makeManager(() => psRow(9200, 60, "npm run dev"));

    const survivors = await mgr.reconcileBackgroundTasks("ws1");
    expect(survivors.map((t) => t.pgids)).toEqual([[9200]]);
    expect(execScripts.some((s) => s.includes("kill -KILL"))).toBe(false);
  });

  it("prunes a group that is no longer in the live scan", async () => {
    let scan = `${psRow(101, 60, "a")}\n${psRow(102, 30, "b")}`;
    const { mgr } = makeManager(() => scan);

    expect(await mgr.reconcileBackgroundTasks("ws1")).toHaveLength(2);
    scan = psRow(101, 120, "a"); // 102 exited
    const survivors = await mgr.reconcileBackgroundTasks("ws1");
    expect(survivors.map((t) => t.pgids)).toEqual([[101]]);
  });
});
