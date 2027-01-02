import { describe, expect, it } from "vitest";
import { availableMemoryBytes, hasMemoryRoom } from "./hostMemory";
import { RESERVED_FREE_MEMORY_BYTES } from "./limits";

describe("host memory", () => {
  it("reads what is available, not what is merely unused", () => {
    const meminfo = "MemTotal:        6063000 kB\nMemFree:          200000 kB\nMemAvailable:    3900000 kB\n";
    expect(availableMemoryBytes(() => meminfo)).toBe(3_900_000 * 1024);
  });

  it("answers null when the figure is missing or unreadable", () => {
    expect(availableMemoryBytes(() => "MemTotal: 1 kB\n")).toBeNull();
    expect(
      availableMemoryBytes(() => {
        throw new Error("ENOENT");
      }),
    ).toBeNull();
  });

  it("holds new work under the reserve, and never on an unknown figure", () => {
    expect(hasMemoryRoom(RESERVED_FREE_MEMORY_BYTES - 1)).toBe(false);
    expect(hasMemoryRoom(RESERVED_FREE_MEMORY_BYTES)).toBe(true);
    expect(hasMemoryRoom(null)).toBe(true);
  });
});
