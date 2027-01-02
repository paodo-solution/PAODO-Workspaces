// MCP server name policy, held to the workspace and drive rules: a pull will turn the name into a folder.
import { AppError } from "../errors/appError";
import { portableNameProblem } from "../files/portableName";

export const MAX_MCP_SERVER_NAME_LENGTH = 100;

export type McpServerNameErrorCode = "MCP_SERVER_NAME_INVALID" | "MCP_SERVER_NAME_CONFLICT";

/** Thrown for both malformed names (INVALID) and collisions (CONFLICT); routes map code → status. */
export class McpServerNameError extends AppError {
  constructor(
    readonly code: McpServerNameErrorCode,
    message: string,
  ) {
    super(code, message);
    this.name = "McpServerNameError";
  }
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

function nameProblem(name: string): string | null {
  if (!name) return "cannot be empty";
  if (name.length > MAX_MCP_SERVER_NAME_LENGTH) return `cannot exceed ${MAX_MCP_SERVER_NAME_LENGTH} characters`;
  if (CONTROL_CHARS.test(name)) return "cannot contain control characters";
  if (name.includes("/") || name.includes("\\")) return "cannot contain path separators";
  if (name.startsWith(".")) return "cannot start with a dot";
  return portableNameProblem(name);
}

/** The trimmed NFC name, or throws MCP_SERVER_NAME_INVALID. */
export function validateMcpServerName(raw: string): string {
  const name = raw.trim().normalize("NFC");
  const problem = nameProblem(name);
  if (problem) throw new McpServerNameError("MCP_SERVER_NAME_INVALID", `MCP server name ${problem}.`);
  return name;
}

/** Two names with the same fold are the same server: agents will match names case-insensitively. */
export function normalizeForUniqueness(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}
