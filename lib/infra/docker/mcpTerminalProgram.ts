// The program an MCP terminal's cage runs: it writes the catalogue, starts the agent's script, and carries its
// `mcp` commands to the app over stdout. The script shares its uid, so the app checks everything it says.
import { MAX_INLINE_BYTES, MCP_TERMINAL_MAX_REQUEST_BYTES, STDERR_SAMPLE_BYTES } from "../limits";
import { MESSAGE_PREFIX } from "./cageMessages";

/** Where the script starts: one folder per server, one JSON file per tool. */
export const CATALOG_MOUNT = "/mcp";
/** Holds the `mcp` command alone, as Docker mounts /tmp without the right to run a program from it. */
export const COMMAND_MOUNT = "/run/paodo";

/** The catalogue by server name, then tool name. */
export type Catalog = Record<string, Record<string, unknown>>;

export interface TerminalStart {
  script: string;
  catalog: Catalog;
}
/** The app's answer to one `mcp` command: `text` goes to stdout, or to stderr with a failing exit code. */
export interface TerminalReply {
  id: number;
  ok: boolean;
  text: string;
}

// Bash, not Node: it starts in a few milliseconds, and a script may call it a hundred times. The loopback of a
// cage without network reaches nothing but the cage itself.
const COMMAND = `#!/bin/bash
exec 3<>/dev/tcp/127.0.0.1/PORT || exit 1
if [ "$#" = 4 ] && [ "$4" = - ]; then
  # One byte past the ceiling is enough to be refused, however much the pipe holds.
  { printf '%s\\0' "$#" "$1" "$2" "$3"; head -c ${MCP_TERMINAL_MAX_REQUEST_BYTES + 1}; printf '\\0'; } >&3
else
  printf '%s\\0' "$#" "$@" >&3
fi
IFS= read -r code <&3 || { echo "mcp: no answer" >&2; exit 1; }
if [ "$code" = 0 ]; then cat <&3; else cat <&3 >&2; fi
exit "$code"
`;

// Plain JavaScript, since it travels as a `node -e` argument.
export const TERMINAL_PROGRAM = `
const { spawn } = await import("node:child_process");
const fs = await import("node:fs");
const net = await import("node:net");
const { createInterface } = await import("node:readline");
const EOL = String.fromCharCode(10);
const send = (message) => process.stdout.write(EOL + ${JSON.stringify(MESSAGE_PREFIX)} + JSON.stringify(message) + EOL);

const waiting = new Map();
let nextId = 1;
const server = net.createServer((socket) => {
  let data = Buffer.alloc(0);
  let asked = false;
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (asked) return;
    data = Buffer.concat([data, chunk]);
    if (data.length > ${MCP_TERMINAL_MAX_REQUEST_BYTES}) {
      asked = true;
      return void socket.end("1" + EOL + "mcp: these arguments are too long." + EOL);
    }
    const fields = data.toString("utf8").split(String.fromCharCode(0));
    if (fields.length < 2 || fields.length < Number(fields[0]) + 2) return;
    asked = true;
    const id = nextId++;
    waiting.set(id, socket);
    socket.on("close", () => waiting.delete(id));
    send({ type: "command", id, argv: fields.slice(1, -1) });
  });
});

function writeCatalog(catalog) {
  for (const [name, tools] of Object.entries(catalog)) {
    const dir = "${CATALOG_MOUNT}/" + name;
    fs.mkdirSync(dir);
    for (const [tool, definition] of Object.entries(tools)) {
      fs.writeFileSync(dir + "/" + tool + ".json", JSON.stringify(definition, null, 2) + EOL, { mode: 0o444 });
    }
    fs.chmodSync(dir, 0o555);
  }
  fs.chmodSync("${CATALOG_MOUNT}", 0o555);
}

// Past its ceiling a stream is counted, not carried: the app would only drop it. The one byte over tells the app
// that there was more, since a script stopped before its end never sends its count.
function forward(stream, name, ceiling) {
  const limit = ceiling + 1;
  let total = 0;
  stream.on("data", (chunk) => {
    if (total < limit) send({ type: "output", stream: name, data: chunk.subarray(0, limit - total).toString("base64") });
    total += chunk.length;
  });
  return () => total;
}

function start({ script, catalog }) {
  writeCatalog(catalog);
  const command = ${JSON.stringify(COMMAND)}.replace("PORT", String(server.address().port));
  fs.writeFileSync("${COMMAND_MOUNT}/mcp", command, { mode: 0o555 });
  const child = spawn("bash", ["-c", script], {
    cwd: "${CATALOG_MOUNT}",
    env: { ...process.env, PATH: "${COMMAND_MOUNT}:" + process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = forward(child.stdout, "stdout", ${MAX_INLINE_BYTES});
  const err = forward(child.stderr, "stderr", ${STDERR_SAMPLE_BYTES});
  const end = (code) => {
    send({ type: "exit", stdoutBytes: out(), stderrBytes: err() });
    process.exit(code);
  };
  child.on("exit", (code, signal) => {
    const status = code ?? (signal === "SIGKILL" ? 137 : 1);
    child.on("close", () => end(status));
    // A background process the script left can hold its output open: it does not outlive the script.
    setTimeout(() => end(status), 200);
  });
}

server.listen(0, "127.0.0.1", () => {
  let started = false;
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const message = JSON.parse(line);
      if (!started) {
        started = true;
        return start(message);
      }
      waiting.get(message.id)?.end((message.ok ? "0" : "1") + EOL + message.text + EOL);
    })
    .on("close", () => process.exit(1));
});
`;
