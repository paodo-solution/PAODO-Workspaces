// The program an MCP server's cage runs: it loads run.ts, then answers calls, one JSON message per line. It shares
// a process with the server's own code, so the app trusts nothing it says beyond what that code could answer.
import { MCP_TOOL_MAX_ERROR_CHARS, MCP_TOOL_MAX_RESULT_BYTES } from "../limits";
import { MESSAGE_PREFIX } from "./cageMessages";

export const SERVER_MOUNT = "/server";

export type LauncherMessage =
  | { type: "ready"; functions: string[] }
  | { type: "load_failed"; error: string }
  | { type: "result"; id: number; result: unknown }
  | { type: "error"; id: number; error: string };

export interface LauncherCall {
  id: number;
  tool: string;
  args: unknown;
}

// Prints go to stderr, never among the answers. fetch names the host it could not reach, for callTool.ts to explain
// a refusal. Free of TypeScript and backslashes, since it travels as a `node -e` argument.
export const LAUNCHER = `
const { createInterface } = await import("node:readline");
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const EOL = String.fromCharCode(10);
const send = (message) => write(EOL + ${JSON.stringify(MESSAGE_PREFIX)} + JSON.stringify(message) + EOL);
const messages = (err) => (err instanceof Error ? [err.message, ...messages(err.cause)] : err ? [String(err)] : []);
const reason = (err) =>
  messages(err).filter((text, i, all) => text && !all.slice(0, i).some((said) => said.includes(text))).join(": ")
    .slice(0, ${MCP_TOOL_MAX_ERROR_CHARS}) || "The tool failed without a message.";

// A syntax error's trace opens with its file and line, which its message leaves out.
const place = (err) => {
  const [first] = String(err?.stack).replace("file://", "").split(EOL);
  return first.startsWith("${SERVER_MOUNT}/") ? first + ": " : "";
};

const plainFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  try {
    return await plainFetch(input, init);
  } catch (err) {
    if (err instanceof TypeError && err.cause) {
      const { origin } = new URL(input instanceof Request ? input.url : input);
      err.message = err.message + " (" + origin + "): " + messages(err.cause).join(": ");
    }
    throw err;
  }
};

async function answer(fn, args) {
  const result = await fn(args);
  const text = JSON.stringify(result);
  if (text === undefined) throw new Error("The tool returned nothing.");
  if (Buffer.byteLength(text) > ${MCP_TOOL_MAX_RESULT_BYTES}) throw new Error("The tool's answer is too long.");
  return JSON.parse(text);
}

let tools;
try {
  ({ tools } = await import("${SERVER_MOUNT}/run.ts"));
  if (typeof tools !== "object" || tools === null) throw new Error("run.ts must export an object named tools.");
} catch (err) {
  send({ type: "load_failed", error: place(err) + reason(err) });
  process.exit(1);
}
send({ type: "ready", functions: Object.keys(tools).filter((name) => typeof tools[name] === "function") });

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, tool, args } = JSON.parse(line);
    answer((input) => tools[tool](input), args).then(
      (result) => send({ type: "result", id, result }),
      (err) => send({ type: "error", id, error: reason(err) }),
    );
  })
  .on("close", () => process.exit(0));
`;
