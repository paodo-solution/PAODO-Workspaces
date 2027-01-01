// A tool's arguments in a few words, for an agent: their names before a call, what was wrong after a refused one.
// The whole schema stays in the tool's file, read on demand.
import type { ErrorObject } from "ajv";
import type { ToolDefinition } from "./files";

const MAX_ARGUMENTS_LENGTH = 120;
const MAX_PROBLEMS = 5;
const MAX_PROBLEM_LENGTH = 200;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

// Keywords that can ask for arguments `properties` does not name.
const UNLISTED = ["$ref", "$dynamicRef", "allOf", "anyOf", "oneOf", "patternProperties"];

/** `run_query(sql, maxRows?)`: required arguments first, cut past a length, so the prompt stays short. */
export function toolSignature({ name, inputSchema }: Pick<ToolDefinition, "name" | "inputSchema">): string {
  const { properties, required, additionalProperties } = inputSchema;
  const needed = new Set(Array.isArray(required) ? required.filter((item) => typeof item === "string") : []);
  const optional = Object.keys(isObject(properties) ? properties : {}).filter((item) => !needed.has(item));
  const shown = [...[...needed].map(oneLine), ...optional.map((item) => `${oneLine(item)}?`)];
  if (!shown.length) {
    const unlisted = isObject(additionalProperties) || UNLISTED.some((keyword) => keyword in inputSchema);
    return `${name}(${unlisted ? "…" : ""})`;
  }
  const whole = `(${shown.join(", ")})`;
  if (whole.length <= MAX_ARGUMENTS_LENGTH) return name + whole;
  for (let kept = shown.length - 1; ; kept--) {
    const hiddenRequired = needed.size - kept;
    const rest = `… ${shown.length - kept} more${hiddenRequired > 0 ? `, ${hiddenRequired} required` : ""}`;
    const cut = `(${[...shown.slice(0, kept), rest].join(", ")})`;
    if (cut.length <= MAX_ARGUMENTS_LENGTH || kept === 0) return name + cut;
  }
}

function problem({ keyword, instancePath, params, message }: ErrorObject): string {
  const parent = instancePath.slice(1).replace(/\//g, ".");
  const at = (name: string) => `'${parent ? `${parent}.` : ""}${name}'`;
  if (keyword === "required") return `missing ${at(params.missingProperty)}`;
  if (keyword === "additionalProperties") return `unknown ${at(params.additionalProperty)}`;
  if (keyword === "unevaluatedProperties") return `unknown ${at(params.unevaluatedProperty)}`;
  const field = parent ? `'${parent}'` : "arguments";
  if (keyword === "enum") {
    const allowed = (params.allowedValues as unknown[]).map((value) => JSON.stringify(value)).join(", ");
    return `${field} must be one of: ${allowed}`;
  }
  return `${field} ${message}`;
}

/** What to fix in a refused call's arguments, the first few problems only. */
export function argumentProblems(errors: ErrorObject[] | null | undefined): string {
  if (!errors?.length) return "wrong arguments";
  const lines = errors.slice(0, MAX_PROBLEMS).map((error) => {
    const text = oneLine(problem(error));
    return text.length > MAX_PROBLEM_LENGTH ? `${text.slice(0, MAX_PROBLEM_LENGTH)}…` : text;
  });
  const hidden = errors.length - lines.length;
  return [...lines, ...(hidden ? [`… ${hidden} more`] : [])].join(", ");
}
