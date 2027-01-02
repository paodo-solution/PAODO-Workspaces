// An MCP server's cage against real Docker: what its code can see and do, and that nothing survives it. On a
// throwaway volume.
import { execFileSync } from "child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Slots } from "../slots";
import { DockerClient } from "./dockerClient";
import { driveCageSeccompPath } from "./driveCageSeccomp";
import { McpServerSandbox } from "./mcpServerSandbox";

// Short enough for a test to wait for; the real limits are pinned nowhere else than limits.ts.
vi.mock("../limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../limits")>()),
  MCP_TOOL_TIMEOUT_MS: 3_000,
  MCP_SERVER_LOAD_TIMEOUT_MS: 4_000,
}));

const IMAGE = process.env.CONTAINER_IMAGE ?? "paodo-workspace";
const VOLUME = `paodo-mcp-test-${process.pid}`;

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function onVolume(snippet: string, stdin = ""): string {
  const args = [
    "run",
    "--rm",
    "-i",
    "--network",
    "none",
    "-u",
    "0",
    "-v",
    `${VOLUME}:/v`,
    IMAGE,
    "bash",
    "-c",
    snippet,
  ];
  return execFileSync("docker", ["--log-level", "error", ...args], { encoding: "utf8", input: stdin }).trim();
}

const cages = () =>
  execFileSync("docker", ["ps", "-aq", "--filter", `label=com.paodo.volume=${VOLUME}`], { encoding: "utf8" }).trim();

const sandbox = new McpServerSandbox(new DockerClient(), {
  image: IMAGE,
  volume: () => VOLUME,
  slots: new Slots(4),
  seccompProfile: driveCageSeccompPath,
  connect: async () => null,
});

const GOOD = `
import fs from "node:fs";
import { execSync } from "node:child_process";
import message from "./data/message.json" with { type: "json" };
import { double } from "./lib/math.ts";

let calls = 0;
export const notATool = 1;
export const tools = {
  double: ({ n }: { n: number }) => ({ total: double(n) }),
  message: () => message,
  noisy: () => {
    console.log("debug");
    process.stdout.write("no newline");
    execSync("echo from a child", { stdio: "inherit" });
    return { ok: "é✓" };
  },
  fails: () => { throw new Error("No such customer."); },
  nothing: () => undefined,
  huge: () => "x".repeat(2 * 1024 * 1024),
  slow: async ({ ms }: { ms: number }) => { await new Promise((r) => setTimeout(r, ms)); return { ms }; },
  loop: () => { for (;;); },
  memory: () => { const kept: Buffer[] = []; for (;;) kept.push(Buffer.alloc(8 * 1024 * 1024, 1)); },
  flood: () => { execSync("cat /dev/zero", { stdio: "inherit" }); },
  quits: () => process.exit(0),
  count: () => ({ calls: ++calls }),
  shell: ({ command }: { command: string }) => {
    try { return { out: execSync(command, { encoding: "utf8", stdio: "pipe" }).trim() }; }
    catch (err) { return { error: String((err as Error).message) }; }
  },
  reach: async ({ url }: { url: string }) => fetch(url).then(() => ({ ok: true }), () => ({ ok: false })),
  env: () => process.env,
  steal: () => fs.readdirSync("/server/.."),
};
`;

describe.skipIf(!dockerAvailable())("MCP server cage, real Docker", () => {
  beforeAll(() => {
    execFileSync("docker", ["volume", "create", VOLUME], { stdio: "ignore" });
    const files = {
      "good/run.ts": GOOD,
      "good/lib/math.ts": "export const double = (n: number) => n * 2;",
      "good/data/message.json": '{"message":"hello"}',
      "other/run.ts": "export const tools = { secret: () => 'OTHER SERVER' };",
      "syntax/run.ts": "export const tools = {",
      "typo/run.ts": 'import "./lib/typo.ts";\nexport const tools = {};\n',
      "typo/lib/typo.ts": "const a = 1;\nconst b = (: 2;\n",
      "noexport/run.ts": "export const other = {};",
      "exits/run.ts": "process.exit(0);",
      "hangs/run.ts": "for (;;);",
      "empty/readme.md": "",
    };
    onVolume(
      `mkdir -p /v/ws1 && echo SECRET > /v/ws1/AGENTS.md && python3 -c '
import json,os,sys
for p,c in json.load(sys.stdin).items():
    p="/v/.mcp-servers/"+p; os.makedirs(os.path.dirname(p),exist_ok=True); open(p,"w").write(c)
' && chown -R 1000:1000 /v`,
      JSON.stringify(files),
    );
  });
  afterEach(() => expect(cages()).toBe(""));
  afterAll(() => {
    execFileSync("docker", ["volume", "rm", "-f", VOLUME], { stdio: "ignore" });
  });

  async function using<T>(folder: string, fn: (s: Awaited<ReturnType<typeof sandbox.open>>) => Promise<T>): Promise<T> {
    const session = await sandbox.open(folder);
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  }
  const call = (tool: string, args: unknown = {}) => using("good", (s) => s.call(tool, args));

  it("runs tools with their own modules and data, several times in one cage", async () => {
    await using("good", async (s) => {
      expect(s.functions.has("double")).toBe(true);
      expect(await s.call("double", { n: 21 })).toEqual({ outcome: "result", result: { total: 42 } });
      expect(await s.call("message", {})).toEqual({ outcome: "result", result: { message: "hello" } });
      await s.call("count", {});
      expect(await s.call("count", {})).toEqual({ outcome: "result", result: { calls: 2 } });
    });
    expect(await call("count")).toEqual({ outcome: "result", result: { calls: 1 } });
  });

  it("answers parallel calls, each with its own result", async () => {
    const started = Date.now();
    const results = await using("good", (s) => Promise.all([900, 600, 300].map((ms) => s.call("slow", { ms }))));
    expect(results.map((r) => r.outcome === "result" && r.result)).toEqual([{ ms: 900 }, { ms: 600 }, { ms: 300 }]);
    expect(Date.now() - started).toBeLessThan(1_800 + 5_000);
  });

  it("keeps what a tool prints out of its answer", async () => {
    expect(await call("noisy")).toEqual({ outcome: "result", result: { ok: "é✓" } });
  });

  it("reports a tool that throws, returns nothing or too much, and goes on", async () => {
    await using("good", async (s) => {
      expect(await s.call("fails", {})).toEqual({ outcome: "error", error: "No such customer." });
      expect(await s.call("nothing", {})).toEqual({ outcome: "error", error: "The tool returned nothing." });
      expect(await s.call("huge", {})).toEqual({ outcome: "error", error: "The tool's answer is too long." });
      expect(await s.call("double", { n: 1 })).toMatchObject({ outcome: "result" });
    });
  });

  it("stops an endless loop, tells the other calls they were interrupted, and ends the session", async () => {
    await using("good", async (s) => {
      const waiting = s.call("slow", { ms: 60_000 });
      const looping = s.call("loop", {});
      const outcomes = (await Promise.all([waiting, looping])).map((r) => r.outcome).sort();
      expect(outcomes).toContain("timed_out");
      expect(s.alive).toBe(false);
      expect(await s.call("double", { n: 1 })).toEqual({ outcome: "interrupted" });
    });
  });

  it("ends a tool that takes all the memory, and says so", async () => {
    expect(await call("memory")).toEqual({ outcome: "out_of_memory" });
  });

  it("ends a tool that floods the app with output, without keeping it", async () => {
    const before = process.memoryUsage().rss;
    expect(await call("flood")).toEqual({ outcome: "interrupted" });
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  it("caps processes and /tmp, and goes on after a tool reaches them", async () => {
    await using("good", async (s) => {
      const out = async (command: string) => JSON.stringify(await s.call("shell", { command }));
      // sh gives up at its first refused fork, where bash retries for seconds.
      const flood = "sh -c 'for i in $(seq 300); do sleep 1 & done' 2>/tmp/err; cat /tmp/err; rm /tmp/err";
      expect(await out(flood)).toMatch(/fork/i);
      expect(await out("(head -c 100M /dev/zero > /tmp/x) 2>&1; true")).toMatch(/No space left/);
      expect(await out("rm /tmp/x; echo ok")).toContain("ok");
    });
  });

  it("makes calls past the ceiling wait their turn", async () => {
    const two = new McpServerSandbox(new DockerClient(), {
      image: IMAGE,
      volume: () => VOLUME,
      slots: new Slots(2),
      seccompProfile: driveCageSeccompPath,
      connect: async () => null,
    });
    let open = 0;
    let most = 0;
    const one = async (n: number) => {
      const session = await two.open("good");
      most = Math.max(most, ++open);
      const outcome = await session.call("double", { n });
      await session.close();
      open -= 1;
      return outcome.outcome === "result" && outcome.result;
    };
    expect(await Promise.all([1, 2, 3, 4, 5].map(one))).toEqual([2, 4, 6, 8, 10].map((total) => ({ total })));
    expect(most).toBe(2);
  });

  it("reports a tool that ends the process as interrupted", async () => {
    expect(await call("quits")).toEqual({ outcome: "interrupted" });
  });

  it("stops at once when the caller stops", async () => {
    const ctrl = new AbortController();
    const session = await sandbox.open("good", ctrl.signal);
    const running = session.call("loop", {});
    setTimeout(() => ctrl.abort(), 200);
    expect(await running).toEqual({ outcome: "aborted" });
    await session.close();
  });

  it("sees only its own folder, read-only, with no network and no key", async () => {
    await using("good", async (s) => {
      const shell = async (command: string) => {
        const answer = await s.call("shell", { command });
        return JSON.stringify(answer.outcome === "result" ? answer.result : answer);
      };
      expect(await shell("ls /server")).toContain("run.ts");
      expect(await shell("grep -rl 'OTHER SERVER' / --include=run.ts --exclude-dir=proc 2>/dev/null; true")).toBe(
        '{"out":""}',
      );
      expect(await shell("ls /workspace /drive /v /server/../ws1")).toContain("error");
      expect(await shell("echo x > /server/run.ts")).toMatch(/Read-only file system/i);
      expect(await shell("rm -rf /server/lib")).toMatch(/Read-only file system/i);
      expect(await shell("touch /etc/x")).toMatch(/Read-only file system/i);
      expect(await shell("id -u")).toBe('{"out":"1000"}');
      expect(await shell("grep CapEff /proc/self/status")).toMatch(/0000000000000000/);
      // The header line alone: no route leads anywhere.
      expect(await shell("wc -l < /proc/net/route")).toBe('{"out":"1"}');
      expect(await s.call("reach", { url: "http://1.1.1.1" })).toEqual({ outcome: "result", result: { ok: false } });
      const env = await s.call("env", {});
      expect(JSON.stringify(env)).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD/i);
    });
    expect(onVolume("cat /v/.mcp-servers/good/run.ts")).toBe(GOOD.trim());
  });

  it.each([
    ["syntax", "load_failed"],
    ["noexport", "load_failed"],
    ["exits", "load_failed"],
    ["empty", "load_failed"],
    ["hangs", "load_timed_out"],
    ["gone", "not_started"],
    ["../ws1", "not_started"],
  ])("does not open %s: %s", async (folder, reason) => {
    await expect(sandbox.open(folder)).rejects.toMatchObject({ reason });
  });

  it("says which file and line has the syntax error", async () => {
    await expect(sandbox.open("syntax")).rejects.toThrow(/^\/server\/run\.ts:1: /);
    await expect(sandbox.open("typo")).rejects.toThrow(/^\/server\/lib\/typo\.ts:2: /);
  });

  it("gives its slot back, whatever happened", async () => {
    const one = new McpServerSandbox(new DockerClient(), {
      image: IMAGE,
      volume: () => VOLUME,
      slots: new Slots(1),
      seccompProfile: driveCageSeccompPath,
      connect: async () => null,
    });
    await expect(one.open("gone")).rejects.toMatchObject({ reason: "not_started" });
    await expect(one.open("syntax")).rejects.toMatchObject({ reason: "load_failed" });
    const session = await one.open("good");
    expect(await session.call("quits", {})).toEqual({ outcome: "interrupted" });
    await (await one.open("good")).close();
  });

  it("removes at boot what a crashed app left", async () => {
    const session = await sandbox.open("good");
    expect(cages()).not.toBe("");
    await sandbox.sweepOrphans();
    expect(cages()).toBe("");
    await session.close();
  });
});
