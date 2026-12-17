import { describe, it, expect } from "vitest";
import { toChatEvent } from "./chatEvent";

const sameRef = (ref: string) => ref;

describe("toChatEvent", () => {
  // The browser has no copy of the status rule, so the server flags a failed result.
  it("flags a tool_result whose result is an error", () => {
    expect(toChatEvent({ type: "tool_result", name: "execute_command", result: "Error: boom" }, sameRef)).toEqual({
      type: "tool_result",
      name: "execute_command",
      result: "Error: boom",
      failed: true,
    });
    expect(toChatEvent({ type: "tool_result", name: "execute_command", result: "ok" }, sameRef)).not.toHaveProperty(
      "failed",
    );
  });
});
