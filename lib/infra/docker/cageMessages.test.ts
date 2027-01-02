import { describe, expect, it, vi } from "vitest";
import { asText, asTextArray, LineReader, parseCageMessage } from "./cageMessages";

describe("asText / asTextArray", () => {
  it("keeps only real strings, so a hostile value is never converted", () => {
    expect(asText("hello")).toBe("hello");
    expect(asText(42)).toBe("");
    expect(asText({ toString: 1, valueOf: 1 })).toBe("");
    expect(asText([["deep"]])).toBe("");
  });

  it("flattens an argv array to strings, non-strings to empty, non-arrays to []", () => {
    expect(asTextArray(["call", "srv", "tool"])).toEqual(["call", "srv", "tool"]);
    expect(asTextArray(["call", { toString: 1 }, 7])).toEqual(["call", "", ""]);
    expect(asTextArray("not an array")).toEqual([]);
  });

  it("never throws on a poisoned object a String() would choke on", () => {
    const poisoned = { toString: 1, valueOf: 1 };
    expect(() => asText(poisoned)).not.toThrow();
    expect(() => asTextArray([poisoned])).not.toThrow();
  });
});

describe("LineReader", () => {
  const push = (reader: LineReader, text: string) => reader.push(Buffer.from(text, "utf-8"));

  it("delivers whole lines and keeps a partial one until its newline", () => {
    const lines: string[] = [];
    const reader = new LineReader(
      1_000,
      (l) => lines.push(l),
      () => {},
    );
    push(reader, "one\ntw");
    push(reader, "o\n");
    expect(lines).toEqual(["one", "two"]);
  });

  it("a throwing line handler drops that line and never escapes, and later lines still arrive", () => {
    const seen: string[] = [];
    const onError = vi.fn();
    const reader = new LineReader(
      1_000,
      (l) => {
        if (l === "boom") throw new Error("hostile line");
        seen.push(l);
      },
      () => {},
      onError,
    );
    expect(() => push(reader, "ok\nboom\nagain\n")).not.toThrow();
    expect(seen).toEqual(["ok", "again"]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("reports a line past the byte ceiling and still delivers the next one", () => {
    const lines: string[] = [];
    const onOverflow = vi.fn();
    const reader = new LineReader(4, (l) => lines.push(l), onOverflow);
    push(reader, "waytoolong\nok\n");
    expect(onOverflow).toHaveBeenCalled();
    expect(lines).toContain("ok");
  });
});

describe("parseCageMessage", () => {
  it("reads a prefixed JSON object and ignores anything else", () => {
    expect(parseCageMessage('@paodo {"type":"exit"}')).toEqual({ type: "exit" });
    expect(parseCageMessage("plain output")).toBeNull();
    expect(parseCageMessage("@paodo not json")).toBeNull();
    expect(parseCageMessage("@paodo 42")).toBeNull();
  });
});
