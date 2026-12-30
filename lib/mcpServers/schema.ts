// Compiles and applies the JSON Schemas of tools.json, the same way when they are saved and when a tool is called.
import vm from "vm";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import draft7 from "ajv/dist/refs/json-schema-draft-07.json";
import { MCP_SCHEMA_CHECK_TIMEOUT_MS } from "../infra/limits";

/** Throws when the schema is broken. The 2020-12 dialect is MCP's default; draft-07 is common too. */
export function compileToolSchema(schema: Record<string, unknown>): ValidateFunction {
  const ajv = new Ajv2020({ allErrors: true, strict: false, logger: false });
  ajv.addMetaSchema(draft7);
  return ajv.compile(schema);
}

// This runs in the app's own process, where a badly written `pattern` could freeze every user for hours. A vm's
// time limit is what can stop a regular expression midway; it throws ERR_SCRIPT_EXECUTION_TIMEOUT.
export function matchesSchema(validate: ValidateFunction, value: unknown): boolean {
  const check = () => validate(value) === true;
  return vm.runInNewContext("check()", { check }, { timeout: MCP_SCHEMA_CHECK_TIMEOUT_MS }) as boolean;
}
