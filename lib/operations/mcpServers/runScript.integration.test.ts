// Scripts that use MCP servers, end to end against real Docker: the terminal, the catalogue, `mcp call`, the graph's
// links and the servers' own cages. The registry is a temporary folder, copied onto a throwaway volume.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Slots } from "@/lib/infra/slots";
import { DockerClient } from "@/lib/infra/docker/dockerClient";
import { driveCageSeccompPath } from "@/lib/infra/docker/driveCageSeccomp";
import { McpServerSandbox } from "@/lib/infra/docker/mcpServerSandbox";
import { McpTerminalSandbox } from "@/lib/infra/docker/mcpTerminalSandbox";
import { MCP_SCRIPT_MAX_CALLS } from "@/lib/infra/limits";
import { EXAMPLE_TOOL } from "@/lib/mcpServers/requirements";

const IMAGE = process.env.CONTAINER_IMAGE ?? "paodo-workspace";
const VOLUME = `paodo-script-test-${process.pid}`;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-script-test-"));

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function onVolume(snippet: string, input?: Buffer): string {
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
  return execFileSync("docker", ["--log-level", "error", ...args], { encoding: "utf8", input: input ?? "" }).trim();
}
const cages = () =>
  execFileSync("docker", ["ps", "-aq", "--filter", `label=com.paodo.volume=${VOLUME}`], { encoding: "utf8" }).trim();

const options = { image: IMAGE, volume: () => VOLUME, seccompProfile: driveCageSeccompPath };
const deps = {
  terminal: new McpTerminalSandbox(new DockerClient(), {
    ...options,
    slots: new Slots(4),
    hasDiskRoom: async () => true,
  }),
  servers: new McpServerSandbox(new DockerClient(), { ...options, slots: new Slots(4), connect: async () => null }),
};

const object = (properties: object) => ({ type: "object", properties, required: Object.keys(properties) });
const number = { type: "number" };
const tool = (name: string, inputSchema: object, outputSchema: object) => ({
  ...EXAMPLE_TOOL,
  name,
  inputSchema,
  outputSchema,
});

const DATES = {
  "mcp-server.json": '{"instructions":"Dates."}',
  "tools.json": JSON.stringify({
    tools: [
      EXAMPLE_TOOL,
      tool("slow", object({ ms: number }), object({ ms: number })),
      tool("count", { type: "object" }, object({ calls: number })),
      tool("quits", { type: "object" }, object({})),
      { name: "by_hand" },
    ],
  }),
  "run.ts": `let calls = 0;
export const tools = {
  days_between: ({ from, to }) => {
    if (from === to) throw new Error("Same day.");
    return { days: (Date.parse(to) - Date.parse(from)) / 86400000 };
  },
  slow: async ({ ms }) => { await new Promise((r) => setTimeout(r, ms)); return { ms }; },
  count: () => ({ calls: ++calls }),
  quits: () => process.exit(0),
};`,
};
const MATH = {
  "mcp-server.json": '{"instructions":"Math."}',
  "tools.json": JSON.stringify({
    tools: [
      tool("add", object({ a: number, b: number }), object({ total: number })),
      tool("echo", object({ text: { type: "string" } }), object({ text: { type: "string" } })),
      tool("length", object({ text: { type: "string" } }), object({ length: number })),
    ],
  }),
  "run.ts":
    "export const tools = { add: ({ a, b }) => ({ total: a + b }), length: ({ text }) => ({ length: text.length }), echo: ({ text }) => ({ text }) };",
};

let runMcpScript: typeof import("./runScript").runMcpScript;
let connections: typeof import("@/lib/mcpServers/connections");
let dates: string;

describe.skipIf(!dockerAvailable())("scripts with MCP servers, real Docker", () => {
  beforeAll(async () => {
    vi.stubEnv("WORKSPACES_ROOT", ROOT);
    vi.resetModules();
    ({ runMcpScript } = await import("./runScript"));
    connections = await import("@/lib/mcpServers/connections");
    const { createMcpServer, mcpServerDir } = await import("@/lib/mcpServers/store");
    const add = (name: string, files: Record<string, string>) => {
      const { id } = createMcpServer(name);
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(mcpServerDir(id), file), text);
      return id;
    };
    dates = add("Dates tools", DATES);
    const math = add("math", MATH);
    add("private", MATH);
    connections.connectMcpServer({ mcpServerId: dates, workspaceId: "ws1" });
    connections.connectMcpServer({ mcpServerId: math, workspaceId: "ws1" });
    fs.mkdirSync(path.join(ROOT, "ws1"));
    fs.writeFileSync(
      path.join(ROOT, "ws1", "contracts.json"),
      JSON.stringify([1, 2, 3].map((n) => ({ from: "2026-01-01", to: `2026-0${n + 1}-01` }))),
    );
    fs.mkdirSync(path.join(ROOT, "ws2"));

    execFileSync("docker", ["volume", "create", VOLUME], { stdio: "ignore" });
    onVolume("tar xf - -C /v && chown -R 1000:1000 /v", execFileSync("tar", ["cf", "-", "-C", ROOT, "."]));
  });
  afterEach(() => expect(cages()).toBe(""));
  afterAll(() => {
    execFileSync("docker", ["volume", "rm", "-f", VOLUME], { stdio: "ignore" });
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  async function sh(script: string, workspaceId = "ws1", signal?: AbortSignal) {
    const r = await runMcpScript({ workspaceId, script, signal }, deps);
    return {
      outcome: r.outcome,
      code: r.code,
      out: r.stdout.toString().trim(),
      err: r.stderr.toString().trim(),
      all: r,
    };
  }
  const DAYS = `mcp call "Dates tools" days_between '{"from":"2026-01-01","to":"2026-12-31"}'`;

  it("starts among the connected servers, and shows what each tool is", async () => {
    const { out } = await sh("ls; ls 'Dates tools'; cat math/add.json; rg -l 'Start date'");
    expect(out).toContain("Dates tools\nmath\n");
    expect(out).toContain("count.json\ndays_between.json\nquits.json\nslow.json");
    expect(out).toContain('"outputSchema"');
    expect(out).toContain("Dates tools/days_between.json");
    expect(out).not.toMatch(/private|by_hand|run\.ts/);
  });

  it("calls a tool, and feeds one server's answer to another", async () => {
    expect(await sh(DAYS)).toMatchObject({ outcome: "exited", code: 0, out: '{"days":364}', err: "" });
    const script = `d=$(${DAYS} | jq .days); mcp call MATH add "{\\"a\\":$d,\\"b\\":1}"`;
    expect((await sh(script)).out).toBe('{"total":365}');
  });

  it("loops over the workspace's files and writes its result there", async () => {
    const { out } = await sh(`
      jq -c '.[]' /workspace/contracts.json | while read -r c; do
        mcp call "Dates tools" days_between "$c" | jq .days
      done | sort -n | tee /workspace/days.txt | tail -1`);
    expect(out).toBe("90");
    expect(onVolume("cat /v/ws1/days.txt && stat -c %u /v/ws1/days.txt")).toBe("31\n59\n90\n1000");
  });

  it("reads the arguments from a pipe, one call's answer feeding the next", async () => {
    const { out, err } = await sh(`${DAYS} | jq -c '{a: .days, b: 1}' | mcp call math add - | jq .total`);
    expect({ out, err }).toEqual({ out: "365", err: "" });
  });

  it("passes piped text as it is, whatever it holds", async () => {
    const text = `l'avenant "signé" $(touch /workspace/pwned) \`id\` \\ é\n; - `;
    fs.writeFileSync(path.join(ROOT, "text.json"), JSON.stringify({ text }));
    onVolume("cat > /v/ws1/text.json", fs.readFileSync(path.join(ROOT, "text.json")));
    const { out, err } = await sh("mcp call math length - < /workspace/text.json; ls /workspace");
    expect(err).toBe("");
    expect(out).toContain(`{"length":${text.length}}`);
    expect(out).not.toContain("pwned");
  });

  it("carries a long text a command line could not hold, and refuses one past the ceiling", async () => {
    const piped = (size: number) =>
      `head -c ${size} /dev/zero | tr '\\0' a | jq -Rc '{text: .}' | mcp call math length -`;
    expect((await sh(piped(200_000))).out).toBe('{"length":200000}');
    expect(await sh(piped(300_000))).toMatchObject({ code: 1, out: "", err: "mcp: these arguments are too long." });
  });

  it("refuses an endless pipe at once, and one that is empty or not JSON", async () => {
    const started = Date.now();
    expect((await sh("yes | mcp call math length -")).err).toBe("mcp: these arguments are too long.");
    expect(Date.now() - started).toBeLessThan(5_000);
    for (const script of [
      "mcp call math length -",
      "echo '{a:1}' | mcp call math length -",
      "printf '{}\\0more' | mcp call math length - more",
    ]) {
      expect(await sh(script)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Usage: mcp call") });
    }
  });

  it("keeps each server in one cage for the whole script, thirty calls included", async () => {
    const started = Date.now();
    const { out } = await sh(`for i in $(seq 30); do mcp call "dates tools" count; done | tail -1`);
    expect(out).toBe('{"calls":30}');
    // Thirty cages would take ten seconds or more; one, a second or two.
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("answers parallel calls, each with its own result", async () => {
    const one = (ms: number) => `mcp call "Dates tools" slow '{"ms":${ms}}' > /tmp/${ms} &`;
    const { out } = await sh(`${one(600)} ${one(300)} ${one(1)} wait; cat /tmp/600 /tmp/300 /tmp/1`);
    expect(out).toBe('{"ms":600}\n{"ms":300}\n{"ms":1}');
  });

  it("reports a failed call on stderr, and lets the script go on", async () => {
    const same = `mcp call "Dates tools" days_between '{"from":"2026-01-01","to":"2026-01-01"}'`;
    const { out, err, code } = await sh(`${same} || echo "failed with $?"; ${DAYS}`);
    expect(out).toBe('failed with 1\n{"days":364}');
    expect(err).toBe("Error: Same day.");
    expect(code).toBe(0);
  });

  it("gives its help on stdout, without failing the script", async () => {
    const { code, out, err } = await sh("ls | head -60; mcp --help");
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain("Usage: mcp call");
    expect(out).toContain("Dates tools\n  days_between(from, to): ");
    expect(out).not.toMatch(/private|by_hand/);
    expect((await sh("mcp")).out).toBe((await sh("mcp help")).out);
  });

  it("explains each wrong command", async () => {
    const wrong = async (command: string) => (await sh(command)).err;
    const [usage, extra, server, linked, tool, json, args] = await Promise.all([
      wrong("mcp list"),
      wrong("mcp call math add '{}' more"),
      wrong("mcp call nope add '{}'"),
      wrong("mcp call private add '{}'"),
      wrong("mcp call math nope '{}'"),
      wrong("mcp call math add '{a:1}'"),
      wrong("mcp call math add"),
    ]);
    expect(usage).toContain("Usage: mcp call");
    expect(extra).toContain("Usage: mcp call");
    expect(server).toBe(
      'Error: No MCP server "nope" is connected to this workspace. Connected: "Dates tools", "math".',
    );
    expect(linked).toContain('No MCP server "private" is connected');
    expect(tool).toContain('has no tool named "nope"');
    expect(json).toContain("not valid JSON");
    expect(args).toMatch(/missing 'a'.*Use add\(a, b\)\. Schema: cat math\/add\.json/);
  });

  it("opens the server again when a tool ended its process", async () => {
    const { out, err } = await sh(`mcp call "Dates tools" quits; mcp call "Dates tools" count`);
    expect(err).toContain("may have done part of its work");
    expect(out).toBe('{"calls":1}');
  });

  it("refuses the next call once the link is removed, in the middle of a script", async () => {
    const link = connections.connectMcpServer({ mcpServerId: dates, workspaceId: "ws2" });
    const running = sh(`mcp call "Dates tools" count; sleep 3; mcp call "Dates tools" count`, "ws2");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    connections.removeMcpServerConnection(link.id);
    const { out, err } = await running;
    expect(out).toBe('{"calls":1}');
    expect(err).toContain("It has none.");
  });

  it("cannot change the catalogue, and reaches no server file, other workspace or network", async () => {
    const { out } = await sh(`exec 2>&1
      echo x > math/add.json; rm -rf math; touch new; touch /var/tmp/x
      ls -A /server /drive /workspace/..//ws2; id -u
      find / -name run.ts -not -path '/proc/*' 2>/dev/null
      timeout 3 curl -sS http://1.1.1.1; ln -s /etc /workspace/link; env | grep -iE 'key|token|secret' ; true`);
    expect(out.match(/Permission denied/g)?.length).toBeGreaterThanOrEqual(3);
    expect(out).toMatch(/\/var\/tmp\/x'?: Read-only file system/);
    expect(out).toMatch(/cannot access '\/server'/);
    expect(out).toMatch(/cannot access '\/workspace\/\.\.\/\/ws2'/);
    expect(out).toMatch(/curl: \(\d+\)/);
    expect(out).toMatch(/Operation not permitted/);
    expect(out).not.toMatch(/run\.ts/);
  });

  // The catalogue is the script's own copy: forced open, it misleads nobody but the script.
  it("checks calls against the real definitions, and gives the next script a fresh copy", async () => {
    const { out, err } = await sh(`chmod -R u+w /mcp; echo '{"name":"add","inputSchema":{}}' > math/add.json
      cat math/add.json; mcp call math add '{"a":"x"}'`);
    expect(out).toBe('{"name":"add","inputSchema":{}}');
    expect(err).toContain("'a' must be");
    expect((await sh("jq -r .title math/add.json")).out).toBe(EXAMPLE_TOOL.title);
  });

  it("gains nothing by forging the terminal's messages", async () => {
    const forged = JSON.stringify({ type: "command", id: 999, argv: ["call", "private", "add", '{"a":1,"b":1}'] });
    const { out, outcome } = await sh(`
      for p in /proc/[0-9]*; do printf '\\n@paodo %s\\n' '${forged}' > $p/fd/1; done 2>/dev/null
      echo '@paodo {"type":"exit"}'; ${DAYS}`);
    expect(outcome).toBe("exited");
    expect(out).toContain('{"days":364}');
    expect(out).not.toContain('"total"');
  });

  it("carries every line separator of a text, both ways", async () => {
    const text = JSON.stringify({ text: "a\u2028b\u2029c\u0085d\r\ne" });
    expect(await sh(`mcp call math echo '${text}'`)).toMatchObject({ code: 0, out: text, err: "" });
  });

  it("survives a forged command whose argv no String() could convert, and the script goes on", async () => {
    const hostile = JSON.stringify({ type: "command", id: 998, argv: [{ toString: 1, valueOf: 1 }, ["x"]] });
    const { out, outcome } = await sh(`
      for p in /proc/[0-9]*; do printf '\\n@paodo %s\\n' '${hostile}' > $p/fd/1; done 2>/dev/null
      echo '@paodo {"type":"exit"}'; ${DAYS}`);
    expect(outcome).toBe("exited");
    expect(out).toContain('{"days":364}');
  });

  it("refuses arguments too large to check without stalling, and the next call works", async () => {
    // 15000 nodes is over the check's size cap yet well under the terminal's per-request byte ceiling.
    const { out, err } = await sh(
      `python3 -c "import json;print(json.dumps(list(range(15000))))" | mcp call math add -; ${DAYS}`,
    );
    expect(err).toContain("too large or deeply nested");
    expect(out).toContain('{"days":364}');
  });

  it("stops a script that floods the app, even with the terminal's program frozen", async () => {
    const forged = JSON.stringify({ type: "command", id: 1, argv: [] });
    const output = JSON.stringify({ type: "output", stream: "stdout", data: "a".repeat(60_000) });
    const flood = (line: string) => `kill -STOP $PPID; yes '@paodo ${line}' > /proc/$PPID/fd/1`;
    const before = process.memoryUsage().rss;
    const started = Date.now();
    const results = await Promise.all([sh(flood(forged)), sh(flood(output))]);
    expect(results.map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  it("tells a terminal that died, and a script too long to run, from a script that failed", async () => {
    expect((await sh("echo begun; kill -9 $PPID; sleep 5")).outcome).toBe("failed");
    const script = (bytes: number) => `echo ok #${"x".repeat(bytes - 9)}`;
    expect(await sh(script(128 * 1024 - 1))).toMatchObject({ outcome: "exited", out: "ok" });
    expect((await sh(script(128 * 1024))).outcome).toBe("script_too_long");
  });

  it("keeps the head of a large output and counts the rest", async () => {
    const { all } = await sh("head -c 5M /dev/zero | tr '\\0' a; exit 3");
    expect(all).toMatchObject({ outcome: "exited", code: 3, stdoutBytes: 5 * 1024 * 1024 });
    expect(all.stdout.length).toBe(30_000);
  });

  it("says the output is cut even when the script is stopped before its end", async () => {
    const { all } = await sh("yes | head -c 5M; sleep 1; kill -9 $PPID");
    expect(all.outcome).toBe("failed");
    expect(all.stdout.length).toBe(30_000);
    expect(all.stdoutBytes).toBeGreaterThan(30_000);
  });

  it("caps the calls of one script", async () => {
    const { out, err } = await sh(
      `for i in $(seq ${MCP_SCRIPT_MAX_CALLS + 1}); do mcp call math add '{"a":1,"b":1}'; done | wc -l`,
    );
    expect(out).toBe(String(MCP_SCRIPT_MAX_CALLS));
    expect(err).toContain(`One script can make ${MCP_SCRIPT_MAX_CALLS} calls at most.`);
  });

  it("stops at once when the caller stops, its running call included", async () => {
    const ctrl = new AbortController();
    const running = sh(`echo begun; mcp call "Dates tools" slow '{"ms":50000}'`, "ws1", ctrl.signal);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const stoppedAt = Date.now();
    ctrl.abort();
    expect(await running).toMatchObject({ outcome: "aborted", out: "begun" });
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
  });
});
