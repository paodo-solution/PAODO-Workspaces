// Compiles and applies the JSON Schemas of tools.json, the same way when they are saved and when a tool is called.
import vm from "vm";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import draft7 from "ajv/dist/refs/json-schema-draft-07.json";
import { MCP_SCHEMA_CHECK_TIMEOUT_MS, MCP_SCHEMAS_KEPT } from "../infra/limits";

/** Throws when the schema is broken. The 2020-12 dialect is MCP's default; draft-07 is common too. */
export function compileToolSchema(schema: Record<string, unknown>): ValidateFunction {
  // Ajv would answer with a promise, and the refusal nobody awaits would stop the whole app.
  if (schema.$async) throw new Error("$async is not supported");
  const ajv = new Ajv2020({ allErrors: true, strict: false, logger: false });
  ajv.addMetaSchema(draft7);
  return ajv.compile(schema);
}

const kept = new Map<string, ValidateFunction>();

// Compiling blocks the app for up to 40ms, so calls share the last ones used, keyed by content: an edited schema is
// never checked with its old rules. Being shared, `errors` must be read before awaiting anything.
export function toolSchemaValidator(schema: Record<string, unknown>): ValidateFunction {
  const key = JSON.stringify(schema);
  const validate = kept.get(key) ?? compileToolSchema(schema);
  kept.delete(key);
  kept.set(key, validate);
  if (kept.size > MCP_SCHEMAS_KEPT) kept.delete(kept.keys().next().value!);
  return validate;
}

// This runs in the app's own process, where a badly written `pattern` could freeze every user for hours. A vm's
// time limit is what can stop a regular expression midway; it throws ERR_SCRIPT_EXECUTION_TIMEOUT.
export function matchesSchema(validate: ValidateFunction, value: unknown): boolean {
  const check = () => validate(value) === true;
  return vm.runInNewContext("check()", { check }, { timeout: MCP_SCHEMA_CHECK_TIMEOUT_MS }) as boolean;
}

export const MAX_VALUE_NODES = 10_000;
export const MAX_VALUE_DEPTH = 100;

// uniqueItems is quadratic and allErrors keeps one object per mismatch, so a huge value makes checking it
// cost far more than the value's own size. Counted before Ajv sees it, with an early stop so the count is cheap.
export function tooBigToCheck(value: unknown, maxNodes = MAX_VALUE_NODES, maxDepth = MAX_VALUE_DEPTH): boolean {
  let nodes = 0;
  const walk = (v: unknown, depth: number): boolean => {
    if (++nodes > maxNodes || depth > maxDepth) return true;
    if (Array.isArray(v)) return v.some((item) => walk(item, depth + 1));
    if (v !== null && typeof v === "object") return Object.values(v).some((item) => walk(item, depth + 1));
    return false;
  };
  return walk(value, 0);
}
