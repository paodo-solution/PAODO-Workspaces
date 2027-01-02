import { EventEmitter } from "events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_TERMINAL_MAX_PENDING_REPLY_BYTES } from "../limits";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  spawn,
}));

import { Slots } from "../slots";
import { MESSAGE_PREFIX } from "./cageMessages";
import type { IDockerClient } from "./dockerClient";
import { McpTerminalSandbox, mcpTerminalCageArgs } from "./mcpTerminalSandbox";

const SPEC = {
  name: "paodo-mcp-terminal-1",
  image: "paodo-workspace",
  volume: "paodo_ws_workspaces",
  workspaceId: "ws1",
  seccompProfile: "/tmp/cage-seccomp.json",
};

describe("mcpTerminalCageArgs", () => {
  it("mounts the workspace alone: no server file, no network", () => {
    const args = mcpTerminalCageArgs(SPEC);
    expect(args.filter((arg) => arg.startsWith("type="))).toEqual([
      "type=volume,source=paodo_ws_workspaces,target=/workspace,volume-subpath=ws1,volume-nocopy",
    ]);
    const joined = args.join(" ");
    for (const flag of [
      "run --rm -i --name paodo-mcp-terminal-1",
      "--label com.paodo.managed=mcp-terminal",
      "--network none",
      "--read-only",
      "--tmpfs /tmp:rw,nosuid,nodev,size=64m",
      "--tmpfs /mcp:rw,nosuid,nodev,noexec,uid=1000,mode=755,size=16m",
      "--user 1000:1000",
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--security-opt seccomp=/tmp/cage-seccomp.json",
      "--memory=256m",
      "--cpus=0.5",
      "--pids-limit=128",
      "-w /mcp",
      "timeout -k 5 300 node --input-type=module -e",
    ]) {
      expect(joined).toContain(flag);
    }
  });

  it.each(["", "..", "ws1/x", ".mcp-servers"])("refuses to mount %j", (workspaceId) => {
    expect(() => mcpTerminalCageArgs({ ...SPEC, workspaceId })).toThrow(/refusing to mount/);
  });
});

describe("answers the terminal has not read", () => {
  // Two bytes per character: the ceiling is in bytes, not in characters.
  const ANSWER = "é".repeat(512 * 1024);
  const FIT = Math.floor(MCP_TERMINAL_MAX_PENDING_REPLY_BYTES / Buffer.byteLength(ANSWER));

  /** A `docker run` client whose stdin keeps what it is given until `read` is called. */
  function fakeClient() {
    const unread: Array<() => void> = [];
    let id = 0;
    const proc = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write: vi.fn((_line: string | Buffer, onSent?: () => void) => void (onSent && unread.push(onSent))),
      }),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => void setImmediate(() => proc.emit("close", null))),
    });
    return {
      proc,
      unread,
      read: () => unread.splice(0).forEach((onSent) => onSent()),
      say: (message: object) => proc.stdout.emit("data", Buffer.from(`${MESSAGE_PREFIX}${JSON.stringify(message)}\n`)),
      async ask(count: number) {
        for (let i = 0; i < count; i++) this.say({ type: "command", id: ++id, argv: [] });
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
  }

  const cmd = vi.fn(async () => ({ stdout: "", stderr: "", code: 0 }));
  beforeEach(() => void cmd.mockClear());

  async function start() {
    const client = fakeClient();
    spawn.mockReturnValue(client.proc);
    const sandbox = new McpTerminalSandbox({ cmd } as unknown as IDockerClient, {
      image: SPEC.image,
      volume: () => SPEC.volume,
      slots: new Slots(1),
      seccompProfile: () => SPEC.seccompProfile,
      hasDiskRoom: async () => true,
    });
    const onCommand = async () => ({ ok: true, text: ANSWER });
    const result = sandbox.run({ workspaceId: "ws1", script: "", catalog: {}, onCommand });
    await vi.waitFor(() => expect(client.proc.stdin.write).toHaveBeenCalledTimes(1));
    return { client, result };
  }

  it("stops the cage past the ceiling, and keeps no more answers", async () => {
    const { client, result } = await start();
    await client.ask(FIT + 10);
    expect(client.proc.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(client.unread.length).toBeLessThanOrEqual(FIT);
    expect((await result).outcome).toBe("failed");
    expect(cmd).toHaveBeenCalledWith("rm", "-f", expect.stringMatching(/^paodo-mcp-terminal-/));
  });

  it("lets through any amount that the terminal reads as it goes", async () => {
    const { client, result } = await start();
    for (let round = 0; round < 4; round++) {
      await client.ask(FIT - 1);
      client.read();
    }
    expect(client.proc.kill).not.toHaveBeenCalled();
    client.say({ type: "exit", stdoutBytes: 0, stderrBytes: 0 });
    client.proc.emit("close", 0);
    expect((await result).outcome).toBe("exited");
  });
});
