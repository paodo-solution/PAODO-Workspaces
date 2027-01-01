// The files a new MCP server starts with, and what the UI shows of them: instructions (editable) and tools.
import fs from "fs";
import path from "path";
import { AppError } from "../errors/appError";
import { readFile, writeFile } from "../files/rootedFs";
import { MAX_INSTRUCTIONS_LENGTH, MAX_TITLE_LENGTH, RUN_FILE, SERVER_FILE, TOOL_NAME, TOOLS_FILE } from "./layout";
import { toolSignature } from "./signature";

const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

// JSON takes no comments, so run.ts says what each of the three files is for.
const INITIAL_RUN_FILE = `// ${SERVER_FILE}: what this MCP server is for, read by the agents that use it.
// ${TOOLS_FILE}: the tools agents can call, in the standard MCP format.
// ${RUN_FILE}: the code PAODO runs, one function per tool, same name, returning plain data.
// Internet access and secrets are set in PAODO. A secret named API_KEY is process.env.API_KEY, for its domains only.
export const tools = {};
`;

// No example tool: every connected agent would see it and could call it.
const INITIAL_FILES: Record<string, string> = {
  [SERVER_FILE]: toJson({ instructions: "" }),
  [TOOLS_FILE]: toJson({ tools: [] }),
  [RUN_FILE]: INITIAL_RUN_FILE,
};

export function writeInitialFiles(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(INITIAL_FILES)) fs.writeFileSync(path.join(dir, name), content);
}

/** What the UI lists of a tool: its title, as descriptions can be long. Its full definition is in tools.json. */
export interface ToolSummary {
  name: string;
  title: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseObject(content: Buffer): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(content.toString("utf-8"));
  return isObject(parsed) ? parsed : null;
}

/** The parsed file, or null when it is missing or is not a JSON object. */
async function readJsonFile(dir: string, file: string): Promise<Record<string, unknown> | null> {
  try {
    return parseObject(await readFile(dir, file));
  } catch {
    return null;
  }
}

/** The same, for a system prompt: a run must start in one synchronous step. */
function readJsonFileSync(dir: string, file: string): Record<string, unknown> | null {
  try {
    return parseObject(
      fs.readFileSync(path.join(dir, file), { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }),
    );
  } catch {
    return null;
  }
}

/** The instructions, "" when there are none, or null when the file cannot give them. */
export async function readInstructions(dir: string): Promise<string | null> {
  const server = await readJsonFile(dir, SERVER_FILE);
  if (!server) return null;
  const { instructions = "" } = server;
  return typeof instructions === "string" ? instructions : null;
}

/** The declared tools in file order, or null when the file, or any tool in it, is malformed. */
export async function readTools(dir: string): Promise<ToolSummary[] | null> {
  const tools = (await readJsonFile(dir, TOOLS_FILE))?.tools;
  if (!Array.isArray(tools)) return null;
  const summaries: ToolSummary[] = [];
  for (const tool of tools as unknown[]) {
    if (!isObject(tool) || typeof tool.name !== "string" || !tool.name) return null;
    summaries.push({ name: tool.name, title: typeof tool.title === "string" ? tool.title : "" });
  }
  return summaries;
}

/** A complete tool: what an agent reads of it, and what a call is checked against. */
export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

// Only complete tools: an incomplete one was written by hand, past the check made on saving. A name is also held to
// the saving rule, since it becomes a file name.
function completeTools(file: Record<string, unknown> | null): ToolDefinition[] {
  const tools = file?.tools;
  if (!Array.isArray(tools)) return [];
  return (tools as unknown[]).flatMap((tool) => {
    if (!isObject(tool)) return [];
    const { name, title, description, inputSchema, outputSchema } = tool;
    if (typeof name !== "string" || !TOOL_NAME.test(name)) return [];
    if (typeof title !== "string" || typeof description !== "string") return [];
    if (!isObject(inputSchema) || !isObject(outputSchema)) return [];
    return [{ name, title, description, inputSchema, outputSchema }];
  });
}

export async function readToolDefinitions(dir: string): Promise<ToolDefinition[]> {
  return completeTools(await readJsonFile(dir, TOOLS_FILE));
}

export async function readToolDefinition(dir: string, name: string): Promise<ToolDefinition | undefined> {
  return (await readToolDefinitions(dir)).find((tool) => tool.name === name);
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

// What every connected agent's system prompt carries of a server: its instructions, its tools' arguments and titles.
// Saving caps instructions and titles, so only files written by hand have them cut here.
export function formatServerForPrompt(name: string, dir: string): string {
  const { instructions } = readJsonFileSync(dir, SERVER_FILE) ?? {};
  const tools = completeTools(readJsonFileSync(dir, TOOLS_FILE));
  return [
    `## ${name}`,
    ...(typeof instructions === "string" && instructions.trim()
      ? [cut(instructions.trim(), MAX_INSTRUCTIONS_LENGTH)]
      : []),
    ...tools.map(
      (tool) => `- ${toolSignature(tool)}: ${cut(tool.title.replace(/\s+/g, " ").trim(), MAX_TITLE_LENGTH)}`,
    ),
  ].join("\n");
}

// Gives the write to run once nothing else can refuse. It keeps the file's other fields; a broken file is refused here
// rather than erased.
export async function prepareInstructions(dir: string, instructions: string): Promise<() => Promise<void>> {
  const server = await readJsonFile(dir, SERVER_FILE);
  if (!server) {
    throw new AppError("CONFLICT", `${SERVER_FILE} is missing or is not a valid JSON object.`, { file: SERVER_FILE });
  }
  return () => writeFile(dir, SERVER_FILE, Buffer.from(toJson({ ...server, instructions }), "utf-8"));
}
