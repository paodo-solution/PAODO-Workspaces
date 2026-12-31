import { describe, expect, it } from "vitest";
import { MCP_SCHEMAS_KEPT } from "../infra/limits";
import { matchesSchema, toolSchemaValidator } from "./schema";

const numberUpTo = (maximum: number) => ({
  type: "object",
  properties: { n: { type: "number", maximum } },
  required: ["n"],
});

describe("toolSchemaValidator", () => {
  it("compiles the same content once, and any other content anew", () => {
    const validate = toolSchemaValidator(numberUpTo(1));
    expect(toolSchemaValidator(numberUpTo(1))).toBe(validate);
    const changed = toolSchemaValidator(numberUpTo(5));
    expect([matchesSchema(validate, { n: 3 }), matchesSchema(changed, { n: 3 })]).toEqual([false, true]);
  });

  it("keeps schemas that share an $id apart", () => {
    const [low, high] = [1, 5].map((max) => toolSchemaValidator({ $id: "same", ...numberUpTo(max) }));
    expect([matchesSchema(low, { n: 3 }), matchesSchema(high, { n: 3 })]).toEqual([false, true]);
  });

  it("refuses a broken schema every time", () => {
    for (let i = 0; i < 2; i += 1) expect(() => toolSchemaValidator({ type: "nope" })).toThrow();
  });

  it("still works after a check stopped midway", () => {
    const schema = { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } } };
    expect(() => matchesSchema(toolSchemaValidator(schema), { a: `${"a".repeat(50)}!` })).toThrow(/timed out/);
    expect(matchesSchema(toolSchemaValidator(schema), { a: "aaa" })).toBe(true);
    expect(matchesSchema(toolSchemaValidator(schema), { a: "b" })).toBe(false);
  });

  it("forgets the schema used the longest ago once full", () => {
    const [first, second] = [toolSchemaValidator(numberUpTo(1000)), toolSchemaValidator(numberUpTo(1001))];
    for (let i = 2; i < MCP_SCHEMAS_KEPT; i += 1) toolSchemaValidator(numberUpTo(1000 + i));
    expect(toolSchemaValidator(numberUpTo(1000))).toBe(first);
    toolSchemaValidator(numberUpTo(5000));
    expect(toolSchemaValidator(numberUpTo(1000))).toBe(first);
    expect(toolSchemaValidator(numberUpTo(1001))).not.toBe(second);
  });
});
