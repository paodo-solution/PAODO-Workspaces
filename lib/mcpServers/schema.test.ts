import { describe, expect, it } from "vitest";
import { MCP_SCHEMAS_KEPT } from "../infra/limits";
import { matchesSchema, MAX_VALUE_NODES, toolSchemaValidator, tooBigToCheck } from "./schema";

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

  it("refuses an asynchronous schema, at its root or inside", () => {
    const schema = numberUpTo(1);
    expect(() => toolSchemaValidator({ $async: true, ...schema })).toThrow("$async is not supported");
    expect(() => toolSchemaValidator({ type: "object", properties: { a: { $async: true, ...schema } } })).toThrow(
      /async/,
    );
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

describe("tooBigToCheck", () => {
  it("passes ordinary values and refuses an oversize or too-deep one", () => {
    expect(tooBigToCheck({ a: 1, b: ["x", "y"], c: { d: true } })).toBe(false);
    expect(tooBigToCheck(Array.from({ length: MAX_VALUE_NODES * 2 }, (_, i) => i))).toBe(true);
    let deep: unknown = 0;
    for (let i = 0; i < 500; i += 1) deep = [deep];
    expect(tooBigToCheck(deep)).toBe(true);
  });

  it("counts a huge value cheaply, stopping at the ceiling instead of walking it all", () => {
    const huge = Array.from({ length: MAX_VALUE_NODES * 100 }, () => ({ a: 1 }));
    const started = Date.now();
    expect(tooBigToCheck(huge)).toBe(true);
    expect(Date.now() - started).toBeLessThan(100);
  });
});
