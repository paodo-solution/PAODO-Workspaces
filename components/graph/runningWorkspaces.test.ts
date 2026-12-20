// The graph's running-agent state: a workspace is running while any of its conversations is, and
// `ready` after a reconnect replaces whatever the tab believed.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRunEvent,
  followRunning,
  NO_RUNNING,
  parseRunEvent,
  RETRY_MS,
  runningIds,
  type RunningRuns,
  type RunSource,
} from "./runningWorkspaces";

const started = (workspaceId: string, conversationId: string) =>
  ({ type: "run_started", workspaceId, conversationId }) as const;
const ended = (workspaceId: string, conversationId: string) =>
  ({ type: "run_ended", workspaceId, conversationId }) as const;

describe("applyRunEvent", () => {
  it("keeps a workspace running until its last conversation ends", () => {
    const runs: RunningRuns = new Map();
    applyRunEvent(runs, started("w1", "c1"));
    applyRunEvent(runs, started("w1", "c2"));
    applyRunEvent(runs, ended("w1", "c1"));
    expect([...runs.keys()]).toEqual(["w1"]);

    applyRunEvent(runs, ended("w1", "c2"));
    expect(runs.size).toBe(0);
  });

  it("ignores an end it never saw start", () => {
    const runs: RunningRuns = new Map();
    applyRunEvent(runs, ended("w1", "c1"));
    expect(runs.size).toBe(0);
  });

  it("replaces everything on ready", () => {
    const runs: RunningRuns = new Map();
    applyRunEvent(runs, started("stale", "c1"));
    applyRunEvent(runs, { type: "ready", running: [{ workspaceId: "w2", conversationId: "c9" }] });
    expect([...runs.keys()]).toEqual(["w2"]);
  });
});

describe("runningIds", () => {
  it("reuses the previous set when nothing changed, so the canvas does not re-render", () => {
    const runs: RunningRuns = new Map([["w1", new Set(["c1"])]]);
    const first = runningIds(NO_RUNNING, runs);
    expect([...first]).toEqual(["w1"]);
    expect(runningIds(first, runs)).toBe(first);

    runs.clear();
    expect(runningIds(first, runs)).toBe(NO_RUNNING);
  });
});

describe("followRunning", () => {
  const CONNECTING = 0;
  const CLOSED = 2;
  const fakeSource = (): RunSource => ({
    readyState: CONNECTING,
    onopen: null,
    onmessage: null,
    onerror: null,
    close: vi.fn(),
  });
  const ready = (running: Array<{ workspaceId: string; conversationId: string }>) =>
    new MessageEvent("message", { data: JSON.stringify({ type: "ready", running }) });

  function setup() {
    const sources: RunSource[] = [];
    const seen: string[][] = [];
    const feed = followRunning(
      () => {
        sources.push(fakeSource());
        return sources.at(-1)!;
      },
      (runs) => seen.push([...runs.keys()]),
    );
    return { feed, sources, seen };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops every dot as soon as the stream errors, and lets the browser retry a dropped connection", () => {
    const { feed, sources, seen } = setup();
    feed.start();
    sources[0].onmessage!(ready([{ workspaceId: "w1", conversationId: "c1" }]));
    sources[0].onerror!(new Event("error"));
    expect(seen).toEqual([["w1"], []]);
    expect(sources).toHaveLength(1);
    expect(sources[0].close).not.toHaveBeenCalled();
  });

  it("reopens a stream the browser gave up on, waiting longer each time until one opens", () => {
    vi.useFakeTimers();
    const { feed, sources } = setup();
    feed.start();
    const giveUp = (source: RunSource) => {
      source.readyState = CLOSED;
      source.onerror!(new Event("error"));
    };

    giveUp(sources[0]);
    expect(sources[0].close).toHaveBeenCalled();
    vi.advanceTimersByTime(RETRY_MS[0]);
    expect(sources).toHaveLength(2);

    giveUp(sources[1]);
    vi.advanceTimersByTime(RETRY_MS[0]);
    expect(sources).toHaveLength(2);
    vi.advanceTimersByTime(RETRY_MS[1] - RETRY_MS[0]);
    expect(sources).toHaveLength(3);

    sources[2].onopen!(new Event("open"));
    giveUp(sources[2]);
    vi.advanceTimersByTime(RETRY_MS[0]);
    expect(sources).toHaveLength(4);
  });

  it("closes the stream, cancels a pending retry and drops the dots on stop", () => {
    vi.useFakeTimers();
    const { feed, sources, seen } = setup();
    feed.start();
    sources[0].onmessage!(ready([{ workspaceId: "w1", conversationId: "c1" }]));
    feed.stop();
    expect(sources[0].close).toHaveBeenCalled();
    expect(seen.at(-1)).toEqual([]);

    feed.start();
    sources[1].readyState = CLOSED;
    sources[1].onerror!(new Event("error"));
    feed.stop();
    vi.advanceTimersByTime(RETRY_MS.at(-1)!);
    expect(sources).toHaveLength(2);
  });
});

describe("parseRunEvent", () => {
  it("accepts the stream's three events and rejects anything else", () => {
    expect(parseRunEvent(JSON.stringify(started("w1", "c1")))).toEqual(started("w1", "c1"));
    expect(parseRunEvent(JSON.stringify({ type: "ready", running: [] }))).toEqual({ type: "ready", running: [] });
    expect(parseRunEvent(JSON.stringify({ type: "ready" }))).toBeNull();
    expect(parseRunEvent(JSON.stringify({ type: "workspaces_changed" }))).toBeNull();
    expect(parseRunEvent("not json")).toBeNull();
  });
});
