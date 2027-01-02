import { describe, expect, it } from "vitest";
import { compileToolSchema } from "./schema";
import { argumentProblems, toolSignature } from "./signature";

const text = { type: "string" };
const signature = (inputSchema: Record<string, unknown>) => toolSignature({ name: "t", inputSchema });
const named = (names: string[], required: string[] = []) =>
  signature({ type: "object", properties: Object.fromEntries(names.map((name) => [name, text])), required });
const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}Number${i}`);

describe("toolSignature", () => {
  it("names the required arguments first, and marks the others", () => {
    expect(named(["maxRows", "sql"], ["sql"])).toBe("t(sql, maxRows?)");
    expect(named([])).toBe("t()");
  });

  it("says when the schema asks for arguments it does not list", () => {
    expect(signature({ type: "object", anyOf: [{ required: ["a"] }] })).toBe("t(…)");
    expect(signature({ type: "object", additionalProperties: text })).toBe("t(…)");
    expect(signature({ type: "object", additionalProperties: false })).toBe("t()");
  });

  it("stays short and on one line, and counts what it leaves out", () => {
    const optional = named(["id", ...many("option", 200)], ["id"]);
    expect(optional).toMatch(/^t\(id, optionNumber0\?, .*, … \d+ more\)$/);
    const required = named([...many("field", 30), "note"], many("field", 30));
    const [, more, needed] = /… (\d+) more, (\d+) required\)$/.exec(required)!;
    expect(Number(more)).toBe(Number(needed) + 1);
    for (const line of [optional, required]) expect(line.length).toBeLessThanOrEqual(121);
    expect(named(["x".repeat(500)], ["x".repeat(500)])).toBe("t(… 1 more, 1 required)");
    expect(named(["a\n## b"])).toBe("t(a ## b?)");
  });
});

describe("argumentProblems", () => {
  const problems = (schema: Record<string, unknown>, value: unknown) => {
    const validate = compileToolSchema({ type: "object", ...schema });
    validate(value);
    return argumentProblems(validate.errors);
  };
  const strict = { properties: { sql: text }, required: ["sql"], additionalProperties: false };

  it("names what is missing and what is unknown, nested too", () => {
    expect(problems(strict, { query: "x" })).toBe("missing 'sql', unknown 'query'");
    const lines = { properties: { lines: { type: "array", items: { type: "object", ...strict } } } };
    expect(problems(lines, { lines: [{ query: "x" }] })).toBe("missing 'lines.0.sql', unknown 'lines.0.query'");
  });

  it("gives the rule a value breaks", () => {
    expect(problems({ properties: { a: { type: "string", pattern: "^x$" } } }, { a: "y" })).toBe(
      `'a' must match pattern "^x$"`,
    );
    expect(problems({ properties: { a: { enum: ["x", 1] } } }, { a: "y" })).toBe(`'a' must be one of: "x", 1`);
    expect(problems(strict, "x")).toBe("arguments must be object");
  });

  it("shows the first few problems only, each cut when long", () => {
    const wrong = Object.fromEntries(many("wrong", 9).map((name) => [name, 1]));
    expect(problems({ additionalProperties: false }, wrong)).toMatch(/'wrongNumber4', … 4 more$/);
    expect(problems({ additionalProperties: false }, { ["x".repeat(5_000)]: 1 }).length).toBeLessThan(210);
  });
});
