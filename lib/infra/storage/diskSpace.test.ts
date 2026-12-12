// checkFreeSpace guards against a full disk, so its math (bavail * bsize vs needed + reserved) is pinned
// against a mocked fs.statfs rather than real free space.

import { afterEach, describe, it, expect, vi } from "vitest";

const statfs = vi.fn();
vi.mock("fs/promises", () => ({ default: { statfs: (...args: unknown[]) => statfs(...args) } }));

import { checkFreeSpace, requireFreeSpace, RESERVED_FREE_BYTES, watchDiskRoom } from "./diskSpace";

describe("checkFreeSpace", () => {
  it("reports ok when free space covers the need plus reserve", async () => {
    statfs.mockResolvedValue({ bavail: 1000, bsize: 1024 });
    const result = await checkFreeSpace("/data", 500 * 1024, 400 * 1024);
    expect(result).toEqual({ ok: true, freeBytes: 1000 * 1024 });
  });

  it("reports not ok when free space is short of need plus reserve", async () => {
    statfs.mockResolvedValue({ bavail: 1000, bsize: 1024 });
    const result = await checkFreeSpace("/data", 700 * 1024, 400 * 1024);
    expect(result).toEqual({ ok: false, freeBytes: 1000 * 1024 });
  });

  it("treats exactly enough space as ok", async () => {
    statfs.mockResolvedValue({ bavail: 900, bsize: 1024 });
    const result = await checkFreeSpace("/data", 500 * 1024, 400 * 1024);
    expect(result.ok).toBe(true);
  });
});

describe("requireFreeSpace", () => {
  it("returns null when there is enough room, against the shared RESERVED_FREE_BYTES reserve", async () => {
    statfs.mockResolvedValue({ bavail: RESERVED_FREE_BYTES / 1024 + 1024, bsize: 1024 });
    expect(await requireFreeSpace("/data", 1024)).toBeNull();
  });

  it("returns a ready-to-return tool error string when short of room", async () => {
    statfs.mockResolvedValue({ bavail: 1, bsize: 1 });
    expect(await requireFreeSpace("/data", RESERVED_FREE_BYTES)).toBe(
      "Error: not enough free disk space to write this file.",
    );
  });
});

describe("watchDiskRoom", () => {
  afterEach(() => vi.useRealTimers());

  it("calls onLow once, the first time the disk is short, then stops checking", async () => {
    vi.useFakeTimers();
    const check = vi.fn(async () => true);
    const onLow = vi.fn();
    watchDiskRoom(check, 1000, onLow);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLow).not.toHaveBeenCalled();
    check.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onLow).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("never runs two checks at once", async () => {
    vi.useFakeTimers();
    const check = vi.fn(() => new Promise<boolean>(() => {}));
    watchDiskRoom(check, 1000, vi.fn());
    await vi.advanceTimersByTimeAsync(5000);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not take a failed check for a low disk", async () => {
    vi.useFakeTimers();
    const onLow = vi.fn();
    watchDiskRoom(() => Promise.reject(new Error("EIO")), 1000, onLow);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onLow).not.toHaveBeenCalled();
  });

  it("ignores a check that lands after it was stopped", async () => {
    vi.useFakeTimers();
    let answer: (ok: boolean) => void = () => {};
    const onLow = vi.fn();
    const stop = watchDiskRoom(() => new Promise<boolean>((r) => (answer = r)), 1000, onLow);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(onLow).not.toHaveBeenCalled();
  });
});
