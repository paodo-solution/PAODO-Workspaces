// What PAODO requires of an MCP server's files before saving them: stricter than the MCP standard, so an agent
// always gets complete tools. Every problem is reported at once, for whoever writes the files to fix in one go.
import { AppError } from "../errors/appError";
import {
  MAX_INSTRUCTIONS_LENGTH,
  MAX_TITLE_LENGTH,
  REQUIRED_FILES,
  RUN_FILE,
  SERVER_FILE,
  TOOL_NAME,
  TOOLS_FILE,
} from "./layout";
import { compileToolSchema } from "./schema";

type JsonObject = Record<string, unknown>;

export interface FileProblem {
  file: string;
  problem: string;
}

/** The tool of EXAMPLE_FILES. A test keeps it valid under the rules below. */
export const EXAMPLE_TOOL = {
  name: "days_between",
  title: "Days between two dates",
  description: "Number of days from one date to another. Negative when the second date comes first.",
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "Start date, YYYY-MM-DD." },
      to: { type: "string", description: "End date, YYYY-MM-DD." },
    },
    required: ["from", "to"],
  },
  outputSchema: {
    type: "object",
    properties: { days: { type: "number" } },
    required: ["days"],
  },
};

const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** A complete server around that tool, for whoever writes one. The same test saves it. */
export const EXAMPLE_FILES: Record<(typeof REQUIRED_FILES)[number], string> = {
  [SERVER_FILE]: toJson({ instructions: "Use these tools for any calculation on dates." }),
  [TOOLS_FILE]: toJson({ tools: [EXAMPLE_TOOL] }),
  [RUN_FILE]: `export const tools = {
  days_between: ({ from, to }: { from: string; to: string }) => ({
    days: (Date.parse(to) - Date.parse(from)) / 86_400_000,
  }),
};
`,
};

// Any of these says what a value can be, so none of them also needs a "type".
const TYPE_KEYWORDS = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "$ref"];
const MAX_REPORTED_PROBLEMS = 20;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBlank = (value: unknown): boolean => typeof value !== "string" || !value.trim();

function parseObject(file: string, content: Buffer, problems: FileProblem[]): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(content.toString("utf-8"));
    if (isObject(parsed)) return parsed;
    problems.push({ file, problem: "must hold a JSON object" });
  } catch (err) {
    problems.push({ file, problem: `cannot be read as JSON: ${err instanceof Error ? err.message : String(err)}` });
  }
  return null;
}

/** Walks into objects and lists, naming each value that has no type. */
function untypedValues(schema: unknown, path: string): string[] {
  if (!isObject(schema) || !TYPE_KEYWORDS.some((keyword) => Object.hasOwn(schema, keyword))) {
    return [`${path}: type is missing`];
  }
  const properties = isObject(schema.properties) ? Object.entries(schema.properties) : [];
  const problems = properties.flatMap(([name, value]) => untypedValues(value, `${path}.${name}`));
  if (schema.type === "array" && !Object.hasOwn(schema, "prefixItems")) {
    problems.push(
      ...(schema.items === undefined ? [`${path}: items is missing`] : untypedValues(schema.items, `${path}[]`)),
    );
  }
  return problems;
}

/** Why the schema itself is broken, or null. */
function invalidSchema(schema: JsonObject): string | null {
  try {
    compileToolSchema(schema);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function schemaProblems(tool: JsonObject, field: "inputSchema" | "outputSchema"): string[] {
  const schema = tool[field];
  if (schema === undefined) return [`${field} is missing`];
  if (!isObject(schema)) return [`${field} must be a JSON Schema object`];
  if (field === "inputSchema" && schema.type !== "object") return [`${field}: type must be "object"`];
  const problems = untypedValues(schema, field);
  if (field === "outputSchema" && schema.type === "object" && !schema.properties && !schema.additionalProperties) {
    problems.push(`${field}: properties is missing`);
  }
  const invalid = problems.length ? null : invalidSchema(schema);
  return invalid ? [`${field} is not a valid JSON Schema: ${invalid}`] : problems;
}

function toolProblems(tool: unknown, index: number, seen: Set<string>): string[] {
  if (!isObject(tool)) return [`tool ${index + 1} must be a JSON object`];
  const problems: string[] = [];
  const { name } = tool;
  if (typeof name !== "string" || !name) problems.push("name is missing");
  else if (!TOOL_NAME.test(name)) {
    problems.push("name can only hold letters, digits, _ - and . (128 at most), and cannot start with - or .");
  } else if (seen.has(name)) problems.push("name is already used by another tool");
  else seen.add(name);
  for (const field of ["title", "description"]) if (isBlank(tool[field])) problems.push(`${field} is missing`);
  if (typeof tool.title === "string") {
    if (tool.title.length > MAX_TITLE_LENGTH) {
      problems.push(`title cannot exceed ${MAX_TITLE_LENGTH} characters. Details go in description`);
    }
    if (/[\r\n]/.test(tool.title.trim())) problems.push("title must be on one line");
  }
  problems.push(...schemaProblems(tool, "inputSchema"), ...schemaProblems(tool, "outputSchema"));
  const label = typeof name === "string" && name ? JSON.stringify(name.slice(0, 128)) : String(index + 1);
  return problems.map((problem) => `tool ${label}: ${problem}`);
}

// Instructions are required once there is a tool to explain: a new server starts with neither.
function instructionsProblems(server: JsonObject, hasTools: boolean): string[] {
  const { instructions = "" } = server;
  if (typeof instructions !== "string") return ["instructions must be a string"];
  if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
    return [`instructions cannot exceed ${MAX_INSTRUCTIONS_LENGTH} characters`];
  }
  return hasTools && isBlank(instructions) ? ["instructions is missing"] : [];
}

// Throws one refusal listing everything missing, or answers the tools' names. `read` gives a file as it would be
// once saved, null if absent.
export async function requireCompleteFiles(read: (file: string) => Promise<Buffer | null>): Promise<string[]> {
  const problems: FileProblem[] = [];
  const add = (file: string, found: string[]) => problems.push(...found.map((problem) => ({ file, problem })));
  const contents = new Map<string, Buffer>();
  for (const file of REQUIRED_FILES) {
    const content = await read(file);
    if (content) contents.set(file, content);
    else add(file, ["is missing"]);
  }

  const toolsFile = contents.get(TOOLS_FILE);
  const declared = toolsFile ? parseObject(TOOLS_FILE, toolsFile, problems) : null;
  const tools = Array.isArray(declared?.tools) ? (declared.tools as unknown[]) : [];
  if (declared && !Array.isArray(declared.tools)) add(TOOLS_FILE, ["tools must be a list"]);
  const seen = new Set<string>();
  add(
    TOOLS_FILE,
    tools.flatMap((tool, index) => toolProblems(tool, index, seen)),
  );

  const serverFile = contents.get(SERVER_FILE);
  const server = serverFile ? parseObject(SERVER_FILE, serverFile, problems) : null;
  if (server) add(SERVER_FILE, instructionsProblems(server, tools.length > 0));

  if (problems.length) throw incompleteFiles(problems);
  return [...seen];
}

/** The refusal for files that cannot be saved: how many problems in the message, each of them in the details. */
export function incompleteFiles(problems: FileProblem[]): AppError {
  const count = `${problems.length} problem${problems.length === 1 ? "" : "s"} to fix`;
  const rest = problems.length > MAX_REPORTED_PROBLEMS ? `, the first ${MAX_REPORTED_PROBLEMS} listed` : "";
  return new AppError("MCP_SERVER_FILES_INVALID", `Nothing was saved: ${count}${rest}`, {
    problems: problems.slice(0, MAX_REPORTED_PROBLEMS),
  });
}
