import { afterEach, describe, expect, it, vi } from "vitest";
import { ROOM_RECHECK_MS } from "./limits";
import { Slots } from "./slots";

describe("Slots", () => {
  afterEach(() => vi.useRealTimers());

  it("grants up to the ceiling, then serves waiters in arrival order", async () => {
    const slots = new Slots(1);
    expect(await slots.acquire(1000)).toBe(true);
    const order: string[] = [];
    const a = slots.acquire(1000).then((ok) => order.push(`a:${ok}`));
    const b = slots.acquire(1000).then((ok) => order.push(`b:${ok}`));
    slots.release();
    await a;
    slots.release();
    await b;
    expect(order).toEqual(["a:true", "b:true"]);
    expect(slots.inUse).toBe(1);
  });

  it("gives up after the wait, and a release then wakes no one who left", async () => {
    vi.useFakeTimers();
    const slots = new Slots(1);
    await slots.acquire(1000);
    const waiting = slots.acquire(1000);
    vi.advanceTimersByTime(1000);
    expect(await waiting).toBe(false);
    slots.release();
    expect(slots.inUse).toBe(0);
  });

  it("gives up at once on an aborted call", async () => {
    const slots = new Slots(1);
    await slots.acquire(1000);
    const ctrl = new AbortController();
    const waiting = slots.acquire(60_000, ctrl.signal);
    ctrl.abort();
    expect(await waiting).toBe(false);
  });

  it("never lets a newcomer overtake a waiter", async () => {
    const slots = new Slots(2);
    await slots.acquire(1000);
    await slots.acquire(1000);
    const waiting = slots.acquire(1000);
    expect(slots.waiting).toBe(1);
    expect(slots.tryAcquire()).toBe(false);
    slots.release();
    expect(await waiting).toBe(true);
    expect(slots.waiting).toBe(0);
  });

  it("holds new work while there is no room, then starts one waiter per check", async () => {
    vi.useFakeTimers();
    let room = false;
    const slots = new Slots(5, () => room);
    expect(slots.tryAcquire()).toBe(true);
    const a = slots.acquire(60_000);
    const b = slots.acquire(60_000);
    vi.advanceTimersByTime(5 * ROOM_RECHECK_MS);
    expect(slots.inUse).toBe(1);

    room = true;
    vi.advanceTimersByTime(ROOM_RECHECK_MS);
    expect(await a).toBe(true);
    expect(slots.inUse).toBe(2);
    vi.advanceTimersByTime(ROOM_RECHECK_MS);
    expect(await b).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("always lets one start, even with no room", async () => {
    const slots = new Slots(5, () => false);
    expect(await slots.acquire(1000)).toBe(true);
    const next = slots.acquire(1000);
    slots.release();
    expect(await next).toBe(true);
    expect(slots.inUse).toBe(1);
  });
});
