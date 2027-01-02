// Free memory of the whole server. /proc/meminfo is not per container, so the app reads the host's from inside its own.
import fs from "fs";
import { RESERVED_FREE_MEMORY_BYTES } from "./limits";
import { createLogger } from "./logger";

const log = createLogger("hostMemory");

/** What Linux can hand out without swapping, or null when it cannot be read (macOS has no /proc). */
export function availableMemoryBytes(read = () => fs.readFileSync("/proc/meminfo", "utf8")): number | null {
  try {
    const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(read())?.[1];
    return kb ? Number(kb) * 1024 : null;
  } catch {
    return null;
  }
}

let short = false;

/** Whether the server keeps its memory reserve. An unreadable figure never blocks anyone. */
export function hasMemoryRoom(available: number | null = availableMemoryBytes()): boolean {
  const room = available === null || available >= RESERVED_FREE_MEMORY_BYTES;
  if (room === short) {
    short = !room;
    if (short) {
      log.warn({ event: "host_memory_low", outcome: "new_work_waits", availableBytes: available }, "low on memory");
    } else {
      log.info(
        { event: "host_memory_recovered", outcome: "new_work_starts", availableBytes: available },
        "memory back",
      );
    }
  }
  return room;
}
