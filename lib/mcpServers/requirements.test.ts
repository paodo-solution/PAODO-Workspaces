import { describe, expect, it } from "vitest";
import { AppError } from "../errors/appError";
import { EXAMPLE_TOOL, requireCompleteFiles } from "./requirements";

const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/** What is refused, with the files given over a complete server's. Null removes a file. */
async function problemsOf(files: Record<string, unknown>): Promise<string[]> {
  const all: Record<string, unknown> = {
    "mcp-server.json": { instructions: "Dates." },
    "tools.json": { tools: [EXAMPLE_TOOL] },
    "run.ts": "export const tools = {};",
    ...files,
  };
  try {
    await requireCompleteFiles(async (file) => (all[file] == null ? null : Buffer.from(text(all[file]))));
    return [];
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return (err as AppError).details?.problems as string[];
  }
}
const ofTools = (...tools: unknown[]) => problemsOf({ "tools.json": { tools } });
/** Problems of one tool, without the prefix naming it. */
const ofTool = async (changes: object) =>
  (await ofTools({ ...EXAMPLE_TOOL, ...changes })).map((problem) => problem.replace(/^tools\.json: tool \S+: /, ""));

describe("requireCompleteFiles", () => {
  it("accepts its own example, and a new server without tools or instructions", async () => {
    expect(await problemsOf({})).toEqual([]);
    expect(await problemsOf({ "mcp-server.json": { instructions: "" }, "tools.json": { tools: [] } })).toEqual([]);
  });

  it("requires the three files, readable", async () => {
    expect(await problemsOf({ "run.ts": null, "tools.json": null })).toEqual([
      "tools.json: is missing",
      "run.ts: is missing",
    ]);
    expect(await problemsOf({ "tools.json": "{ nope" })).toEqual(["tools.json: is not valid JSON"]);
    expect(await problemsOf({ "tools.json": [] })).toEqual(["tools.json: must hold a JSON object"]);
    expect(await problemsOf({ "tools.json": {} })).toEqual(["tools.json: tools must be a list"]);
  });

  it("requires instructions once there is a tool", async () => {
    expect(await problemsOf({ "mcp-server.json": { instructions: "  " } })).toEqual([
      "mcp-server.json: instructions is missing",
    ]);
    expect(await problemsOf({ "mcp-server.json": { instructions: 3 } })).toHaveLength(1);
    expect(await problemsOf({ "mcp-server.json": { instructions: "a".repeat(4_001) } })).toHaveLength(1);
  });

  it("names every missing field of a tool at once", async () => {
    expect(await ofTools({ name: "send" })).toEqual(
      ["title", "description", "inputSchema", "outputSchema"].map(
        (field) => `tools.json: tool "send": ${field} is missing`,
      ),
    );
    expect(await ofTool({ title: " ", description: 3 })).toEqual(["title is missing", "description is missing"]);
    expect(await ofTools(null)).toEqual(["tools.json: tool 1 must be a JSON object"]);
  });

  it("keeps titles short, as they go into every connected agent's context", async () => {
    expect(await ofTool({ title: "a".repeat(100) })).toEqual([]);
    expect(await ofTool({ title: "a".repeat(101) })).toEqual([
      "title cannot exceed 100 characters. Details go in description",
    ]);
    expect(await ofTool({ title: "One\ntwo" })).toEqual(["title must be on one line"]);
    expect(await ofTool({ description: "a".repeat(5_000) })).toEqual([]);
  });

  it("requires a usable name, unique in the server", async () => {
    expect((await ofTools({ ...EXAMPLE_TOOL, name: undefined }))[0]).toBe("tools.json: tool 1: name is missing");
    for (const name of ["a b", "a/b", "..", ".x", "-x", "é", "a".repeat(129)]) {
      expect((await ofTools({ ...EXAMPLE_TOOL, name }))[0]).toContain("name can only hold");
    }
    expect((await ofTools(EXAMPLE_TOOL, EXAMPLE_TOOL))[0]).toContain("already used");
  });

  it("requires a type for every argument and every value returned, nested ones included", async () => {
    const object = (properties: object) => ({ type: "object", properties });
    expect(await ofTool({ inputSchema: object({ a: {}, b: object({ c: { description: "x" } }) }) })).toEqual([
      "inputSchema.a: type is missing",
      "inputSchema.b.c: type is missing",
    ]);
    expect(await ofTool({ outputSchema: object({ rows: { type: "array", items: object({ id: {} }) } }) })).toEqual([
      "outputSchema.rows[].id: type is missing",
    ]);
    expect(await ofTool({ outputSchema: object({ rows: { type: "array" } }) })).toEqual([
      "outputSchema.rows: items is missing",
    ]);
    expect(await ofTool({ inputSchema: object({ level: { enum: ["low", "high"] } }) })).toEqual([]);
  });

  it("accepts a tool without arguments, but not one that hides what it returns", async () => {
    expect(await ofTool({ inputSchema: { type: "object" } })).toEqual([]);
    expect(await ofTool({ inputSchema: { type: "string" } })).toEqual(['inputSchema: type must be "object"']);
    expect(await ofTool({ outputSchema: { type: "object" } })).toEqual(["outputSchema: properties is missing"]);
    expect(await ofTool({ outputSchema: { type: "number" } })).toEqual([]);
  });

  it("refuses a schema that is not one, and accepts both common dialects", async () => {
    const wrong = await ofTool({ inputSchema: { type: "object", properties: { a: { type: "text" } } } });
    expect(wrong[0]).toContain("inputSchema is not a valid JSON Schema");
    for (const $schema of ["https://json-schema.org/draft/2020-12/schema", "http://json-schema.org/draft-07/schema#"]) {
      expect(await ofTool({ inputSchema: { ...EXAMPLE_TOOL.inputSchema, $schema } })).toEqual([]);
    }
  });

  it("lists the first problems in its message, and counts the rest", async () => {
    const tools = Array.from({ length: 30 }, (_, i) => ({ ...EXAMPLE_TOOL, name: `t${i}`, title: "" }));
    const files: Record<string, string> = {
      "tools.json": text({ tools }),
      "run.ts": "",
      "mcp-server.json": '{"instructions":"x"}',
    };
    const refusal = requireCompleteFiles(async (file) => Buffer.from(files[file]));
    await expect(refusal).rejects.toThrow(/Nothing was saved[\s\S]*"t0": title is missing[\s\S]*and 10 more$/);
  });
});
