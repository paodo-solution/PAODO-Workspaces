import { afterEach, describe, it, expect, vi } from "vitest";
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { messagesToTranscript } from "./messageSerialization";
import type { AgentEvent, RunAgentOptions } from "./runner";
import * as broker from "./runBroker";
import { ExecutionCapacity, ExecutionCapacityReachedError } from "./executionCapacity";
import { subscribe as onAppEvent, type AppEvent } from "../infra/realtime/eventHub";
import { PLACE_WAIT_MS } from "../infra/limits";
import { addConnection, removeConnection } from "../infra/realtime/wsHub";
import type { WebSocket } from "ws";

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

// Minimal StartRunParams with the disk/usage/services seams stubbed out.
let counter = 0;
function params(
  run: typeof import("./runner").runAgent,
  extra: Partial<broker.StartRunParams> = {},
): broker.StartRunParams {
  const n = counter++;
  return {
    workspaceId: `ws-${n}`,
    workspaceName: "test",
    workspaceDir: "/tmp",
    conversationId: `conv-${n}`,
    messages: [] as BaseMessage[],
    userInput: "go",
    maxIterations: 5,
    run,
    onTurnUsage: vi.fn(),
    onRunError: vi.fn(),
    onPersist: vi.fn(),
    ...extra,
    maxRunMinutes: extra.maxRunMinutes ?? 5,
  };
}

describe("runBroker", () => {
  afterEach(() => vi.useRealTimers());

  it("pins the provider cache scope to the persisted conversation", async () => {
    let received: RunAgentOptions | undefined;
    const run = async function* (_m: unknown, _u: unknown, _d: unknown, _id: unknown, options: RunAgentOptions) {
      received = options;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const p = params(run, { runOptions: { conversationId: "wrong-conversation" } });

    broker.startRun(p);
    await tick();

    expect(received?.conversationId).toBe(p.conversationId);
  });

  it("replays buffered events to a late subscriber, then streams live ones", async () => {
    const gate = deferred();
    const run = async function* () {
      yield { type: "token", content: "a" } as AgentEvent;
      await gate.promise;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run);
    broker.startRun(p);
    await tick(); // let the first token land in the buffer

    const received: AgentEvent[] = [];
    const sub = broker.subscribe(p.workspaceId, p.conversationId, (e) => received.push(e));
    expect(sub).not.toBeNull();
    expect(sub!.replay).toEqual([{ type: "token", content: "a" }]);
    expect(sub!.userInput).toBe("go");

    gate.resolve();
    await tick();
    expect(received).toContainEqual({ type: "done" });
    expect(p.onPersist).toHaveBeenCalledOnce();
  });

  it("emits done only once the run is over and persisted, so a message sent on done starts a new run", async () => {
    // The runner's finally commits the workspace snapshot after yielding `done`; this gate stands in for it.
    const commit = deferred();
    const run = async function* () {
      try {
        yield { type: "token", content: "hello" } as AgentEvent;
        yield { type: "done" } as AgentEvent;
      } finally {
        await commit.promise;
      }
    } as unknown as typeof import("./runner").runAgent;
    const quick = async function* () {
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const p = params(run);

    broker.startRun(p);
    const received: AgentEvent[] = [];
    let onDone: { running: boolean; persisted: boolean; next: ReturnType<typeof broker.startRun> } | null = null;
    broker.subscribe(p.workspaceId, p.conversationId, (event) => {
      received.push(event);
      if (event.type !== "done") return;
      onDone = {
        running: broker.isRunning(p.workspaceId, p.conversationId),
        persisted: vi.mocked(p.onPersist!).mock.calls.length === 1,
        next: broker.startRun({ ...p, userInput: "second", run: quick }),
      };
    });
    await tick();
    expect(received).toEqual([{ type: "token", content: "hello" }]);
    expect(broker.isRunning(p.workspaceId, p.conversationId)).toBe(true);

    commit.resolve();
    await tick();
    expect(received.filter((e) => e.type === "done")).toHaveLength(1);
    expect(onDone).toMatchObject({ running: false, persisted: true, next: { alreadyRunning: false } });
  });

  it("fans the same live events out to multiple subscribers", async () => {
    const gate = deferred();
    const run = async function* () {
      await gate.promise;
      yield { type: "token", content: "x" } as AgentEvent;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run);
    broker.startRun(p);
    const a: AgentEvent[] = [];
    const b: AgentEvent[] = [];
    broker.subscribe(p.workspaceId, p.conversationId, (e) => a.push(e));
    broker.subscribe(p.workspaceId, p.conversationId, (e) => b.push(e));

    gate.resolve();
    await tick();
    expect(a).toEqual([{ type: "token", content: "x" }, { type: "done" }]);
    expect(b).toEqual(a);
  });

  it("rejects a second run for the same conversation, and stop() aborts the first", async () => {
    const run = async function* (_m: unknown, _u: unknown, _d: unknown, _id: unknown, opts: RunAgentOptions) {
      await new Promise<void>((res) => {
        if (opts.signal?.aborted) return res();
        opts.signal?.addEventListener("abort", () => res());
      });
      yield { type: "error", message: "AbortError: This operation was aborted" } as AgentEvent;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run);
    expect(broker.startRun(p).alreadyRunning).toBe(false);
    expect(broker.isRunning(p.workspaceId, p.conversationId)).toBe(true);
    expect(broker.startRun(p).alreadyRunning).toBe(true);
    const received: AgentEvent[] = [];
    broker.subscribe(p.workspaceId, p.conversationId, (event) => received.push(event));

    expect(broker.stop(p.workspaceId, p.conversationId)).toBe(true);
    await tick();
    expect(broker.isRunning(p.workspaceId, p.conversationId)).toBe(false);
    expect(received).toEqual([
      { type: "error", code: "CANCELLED", message: "Conversation stopped by the user." },
      { type: "done" },
    ]);
    expect(p.onRunError).toHaveBeenCalledWith(expect.any(String), {
      code: "CANCELLED",
      message: "Conversation stopped by the user.",
    });
  });

  it("emits a stable timeout error before done when the workspace limit expires", async () => {
    const run = async function* (_m: unknown, _u: unknown, _d: unknown, _id: unknown, opts: RunAgentOptions) {
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve();
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "error", message: "AbortError: provider request aborted" } as AgentEvent;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run, { workspaceName: "Slow workspace", maxRunMinutes: 0.001 });
    broker.startRun(p);
    const received: AgentEvent[] = [];
    broker.subscribe(p.workspaceId, p.conversationId, (event) => received.push(event));

    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(received).toEqual([
      {
        type: "error",
        code: "TIMEOUT",
        message: 'Workspace "Slow workspace" exceeded its 0.001-minute execution limit.',
      },
      { type: "done" },
    ]);
    expect(p.onRunError).toHaveBeenCalledWith(expect.any(String), {
      code: "TIMEOUT",
      message: 'Workspace "Slow workspace" exceeded its 0.001-minute execution limit.',
    });
  });

  it("returns null when subscribing to a conversation with no run", () => {
    expect(broker.subscribe("nope", "nope", () => {})).toBeNull();
    expect(broker.isRunning("nope", "nope")).toBe(false);
  });

  it("refuses the next run at once when too many already wait, and releases the slot when a run ends", async () => {
    const capacity = new ExecutionCapacity(1, 0);
    const gate = deferred();
    const run = async function* () {
      await gate.promise;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const first = params(run, { capacity });
    const rejected = params(run, { capacity });

    expect(broker.startRun(first)).toEqual({ alreadyRunning: false });
    expect(broker.startRun(rejected)).toEqual({
      alreadyRunning: false,
      capacityReached: { active: 1, limit: 1, available: 0, atCapacity: true },
    });

    gate.resolve();
    await tick();
    expect(broker.startRun(rejected)).toEqual({ alreadyRunning: false });
    await tick();
  });

  describe("waiting for a place", () => {
    const instant = async function* () {
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const replayOf = (p: broker.StartRunParams) => broker.subscribe(p.workspaceId, p.conversationId, () => {})!.replay;

    it("starts the 11th run once a place frees up, in arrival order", async () => {
      const capacity = new ExecutionCapacity(10);
      const held = Array.from({ length: 10 }, () => capacity.tryAcquire()!);
      const started: string[] = [];
      const runs = ["11th", "12th"].map((name) => {
        const run = async function* () {
          started.push(name);
          yield { type: "done" } as AgentEvent;
        } as unknown as typeof import("./runner").runAgent;
        return params(run, { capacity });
      });
      for (const p of runs) expect(broker.startRun(p)).toEqual({ alreadyRunning: false });
      await tick();
      expect(started).toEqual([]);
      expect(broker.isRunning(runs[0].workspaceId, runs[0].conversationId)).toBe(true);
      expect(replayOf(runs[0])).toEqual([{ type: "queued", waiting: true }]);

      held[0].release();
      await tick();
      await tick();
      expect(started).toEqual(["11th", "12th"]);
      expect(replayOf(runs[0])).toEqual([
        { type: "queued", waiting: true },
        { type: "queued", waiting: false },
        { type: "done" },
      ]);
      expect(capacity.snapshot().active).toBe(9);
    });

    it("does not count the wait against the workspace's time limit", async () => {
      vi.useFakeTimers();
      const capacity = new ExecutionCapacity(1);
      const held = capacity.tryAcquire()!;
      let aborted: boolean | undefined;
      const run = async function* (_m: unknown, _u: unknown, _d: unknown, _id: unknown, options: RunAgentOptions) {
        aborted = options.signal!.aborted;
        yield { type: "done" } as AgentEvent;
      } as unknown as typeof import("./runner").runAgent;
      broker.startRun(params(run, { capacity, maxRunMinutes: 1 }));
      await vi.advanceTimersByTimeAsync(90_000);
      held.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(aborted).toBe(false);
    });

    it("refuses after the wait, keeping the prompt and the reason in the conversation", async () => {
      vi.useFakeTimers();
      const capacity = new ExecutionCapacity(1);
      const held = capacity.tryAcquire()!;
      const p = params(instant, { capacity });
      broker.startRun(p);
      await vi.advanceTimersByTimeAsync(PLACE_WAIT_MS);
      expect(replayOf(p).slice(1)).toEqual([
        { type: "error", code: "CAPACITY_REACHED", message: expect.stringContaining("1/1 agent runs are active") },
        { type: "done" },
      ]);
      expect(messagesToTranscript(p.messages).map((m) => m.role)).toEqual(["user", "error"]);
      expect(p.onPersist).toHaveBeenCalled();
      expect(capacity.snapshot().active).toBe(1);
      held.release();
    });

    it("leaves the queue on Stop", async () => {
      const capacity = new ExecutionCapacity(1);
      const held = capacity.tryAcquire()!;
      const p = params(instant, { capacity });
      broker.startRun(p);
      expect(broker.stop(p.workspaceId, p.conversationId)).toBe(true);
      await tick();
      expect(replayOf(p).slice(1)).toMatchObject([{ type: "error", code: "CANCELLED" }, { type: "done" }]);
      expect(messagesToTranscript(p.messages).map((m) => m.role)).toEqual(["user", "error"]);
      held.release();
      expect(capacity.snapshot().active).toBe(0);
    });
  });

  it("publishes run_started and run_ended, and lists the run across workspaces while it runs", async () => {
    const gate = deferred();
    const run = async function* () {
      await gate.promise;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const p = params(run);
    const events: AppEvent[] = [];
    const off = onAppEvent((e) => events.push(e));
    // An app tab open on the workspace: told which conversation started, so it can follow the run.
    const tab = { readyState: 1, bufferedAmount: 0, send: vi.fn() } as unknown as WebSocket;
    addConnection(p.workspaceId, tab);

    broker.startRun(p);
    expect(broker.runningConversations()).toContainEqual({
      workspaceId: p.workspaceId,
      conversationId: p.conversationId,
    });
    expect(tab.send).toHaveBeenCalledWith(JSON.stringify({ type: "run_started", conversationId: p.conversationId }));
    gate.resolve();
    await tick();
    await tick();
    off();
    removeConnection(p.workspaceId, tab);

    const ids = { workspaceId: p.workspaceId, conversationId: p.conversationId };
    expect(events.filter((e) => e.type.startsWith("run_"))).toEqual([
      { type: "run_started", ...ids },
      { type: "run_ended", ...ids },
    ]);
    expect(broker.runningConversations()).not.toContainEqual(ids);
  });

  it("still runs and finishes when telling an app tab about the start throws", async () => {
    const run = async function* () {
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;
    const p = params(run);
    const broken = {
      readyState: 1,
      bufferedAmount: 0,
      send: vi.fn(() => {
        throw new Error("socket closed");
      }),
    } as unknown as WebSocket;
    addConnection(p.workspaceId, broken);

    expect(() => broker.startRun(p)).not.toThrow();
    await tick();
    await tick();
    removeConnection(p.workspaceId, broken);

    expect(p.onPersist).toHaveBeenCalled();
    expect(broker.isRunning(p.workspaceId, p.conversationId)).toBe(false);
  });

  describe("startExternalRun", () => {
    it("buffers + fans out producer-published events, and marks the conversation running", async () => {
      const ext = await broker.startExternalRun("ws-ext", "conv-ext", "hello");
      expect(ext).not.toBeNull();
      expect(broker.isRunning("ws-ext", "conv-ext")).toBe(true);
      expect(broker.runningConversationIds("ws-ext")).toContain("conv-ext");

      // Event published before anyone subscribes is replayed on attach.
      ext!.publish({ type: "token", content: "a" });
      const received: AgentEvent[] = [];
      const sub = broker.subscribe("ws-ext", "conv-ext", (e) => received.push(e));
      expect(sub).not.toBeNull();
      expect(sub!.replay).toEqual([{ type: "token", content: "a" }]);
      expect(sub!.userInput).toBe("hello");

      // Subsequent events stream live to the subscriber.
      ext!.publish({ type: "token", content: "b" });
      expect(received).toEqual([{ type: "token", content: "b" }]);

      ext!.publish({ type: "done" });
      ext!.finish();
      expect(broker.isRunning("ws-ext", "conv-ext")).toBe(false);
    });

    it("publishes run_started on start and run_ended once, however often finish() is called", async () => {
      const events: AppEvent[] = [];
      const off = onAppEvent((e) => events.push(e));
      const ext = await broker.startExternalRun("ws-ext-ev", "conv-ext-ev", "x");
      ext!.finish();
      ext!.finish();
      off();
      const ids = { workspaceId: "ws-ext-ev", conversationId: "conv-ext-ev" };
      expect(events).toEqual([
        { type: "run_started", ...ids },
        { type: "run_ended", ...ids },
      ]);
    });

    it("starts and frees its session when telling an app tab about the start throws", async () => {
      const broken = {
        readyState: 1,
        bufferedAmount: 0,
        send: vi.fn(() => {
          throw new Error("socket closed");
        }),
      } as unknown as WebSocket;
      addConnection("ws-ext-broken", broken);
      const ext = await broker.startExternalRun("ws-ext-broken", "conv-ext-broken", "x");
      removeConnection("ws-ext-broken", broken);

      expect(ext).not.toBeNull();
      ext!.finish();
      expect(broker.isRunning("ws-ext-broken", "conv-ext-broken")).toBe(false);
    });

    it("rejects a second external run for a conversation already running", async () => {
      const first = await broker.startExternalRun("ws-ext2", "conv-ext2", "x");
      expect(first).not.toBeNull();
      expect(await broker.startExternalRun("ws-ext2", "conv-ext2", "x")).toBeNull();
      first!.finish();
    });

    it("exposes a signal that stop() aborts, so a Stop on the callee's own tab halts its runner", async () => {
      const ext = await broker.startExternalRun("ws-ext3", "conv-ext3", "x");
      expect(ext).not.toBeNull();
      expect(ext!.signal.aborted).toBe(false);

      expect(broker.stop("ws-ext3", "conv-ext3")).toBe(true);
      expect(ext!.signal.aborted).toBe(true);
      ext!.finish();
    });

    it("refuses at once when too many runs already wait, and recovers after finish", async () => {
      const capacity = new ExecutionCapacity(1, 0);
      const first = await broker.startExternalRun("ws-cap", "conv-cap-1", "x", { capacity });

      await expect(broker.startExternalRun("ws-cap", "conv-cap-2", "x", { capacity })).rejects.toThrow(
        ExecutionCapacityReachedError,
      );
      first!.finish();
      const next = await broker.startExternalRun("ws-cap", "conv-cap-2", "x", { capacity });
      expect(next).not.toBeNull();
      next!.finish();
    });

    it("waits for a place, visible as running meanwhile", async () => {
      const capacity = new ExecutionCapacity(1);
      const first = await broker.startExternalRun("ws-wait", "conv-wait-1", "x", { capacity });
      const waiting = broker.startExternalRun("ws-wait", "conv-wait-2", "x", { capacity });
      expect(broker.isRunning("ws-wait", "conv-wait-2")).toBe(true);
      first!.finish();
      const second = await waiting;
      expect(broker.subscribe("ws-wait", "conv-wait-2", () => {})!.replay).toEqual([
        { type: "queued", waiting: true },
        { type: "queued", waiting: false },
      ]);
      second!.finish();
      expect(capacity.snapshot().active).toBe(0);
    });

    it("throws and closes the session when no place frees up in time", async () => {
      vi.useFakeTimers();
      const capacity = new ExecutionCapacity(1);
      const held = capacity.tryAcquire();
      const refused = expect(broker.startExternalRun("ws-late", "conv-late", "x", { capacity })).rejects.toThrow(
        ExecutionCapacityReachedError,
      );
      await vi.advanceTimersByTimeAsync(PLACE_WAIT_MS);
      await refused;
      expect(broker.isRunning("ws-late", "conv-late")).toBe(false);
      held!.release();
    });

    it("stops waiting when the caller is stopped, without taking a place", async () => {
      const capacity = new ExecutionCapacity(1);
      const held = capacity.tryAcquire();
      const caller = new AbortController();
      const waiting = broker.startExternalRun("ws-stop", "conv-stop", "x", { capacity, callerSignal: caller.signal });
      caller.abort();
      (await waiting)!.finish("cancelled");
      expect(broker.isRunning("ws-stop", "conv-stop")).toBe(false);
      expect(capacity.snapshot().active).toBe(1);
      held!.release();
    });
  });
});

describe("runBroker — the reason a run stopped survives on the history", () => {
  it("records the failure onto the history it persists, so a reload can still show it", async () => {
    // The runner mutates the conversation's live array in place and the broker persists that same
    // array at run end. Without the note, a failed run persists as a prompt with no reply.
    const messages = [new HumanMessage("audit the data")] as BaseMessage[];
    const run = async function* () {
      yield {
        type: "error",
        code: "PROVIDER_CREDIT_EXHAUSTED",
        message: "The deepseek account has run out of credit.",
      } as AgentEvent;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run, { messages });
    broker.startRun(p);
    await tick();

    expect(messagesToTranscript(messages).at(-1)).toEqual({
      role: "error",
      content: "The deepseek account has run out of credit.",
    });
    // Stamped before the persist that writes it to disk, not after.
    expect(p.onPersist).toHaveBeenCalled();
  });

  it("keeps only the first reason when a run emits several errors", async () => {
    const messages = [new HumanMessage("go")] as BaseMessage[];
    const run = async function* () {
      yield { type: "error", message: "first" } as AgentEvent;
      yield { type: "error", message: "second" } as AgentEvent;
      yield { type: "done" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    broker.startRun(params(run, { messages }));
    await tick();

    expect(messagesToTranscript(messages).filter((m) => m.role === "error")).toEqual([
      { role: "error", content: "first" },
    ]);
  });
});

describe("runBroker — a run that dies before the loop still reports itself", () => {
  it("turns a throw from outside the agent loop into a visible error and closes the stream", async () => {
    // buildModel's error for a model the provider dropped escapes runAgent before its error-event loop, so the
    // broker is the only layer left to report it.
    const messages = [new HumanMessage("go")] as BaseMessage[];
    const run = (() => {
      throw new Error('no model selected for provider "deepseek"');
    }) as unknown as typeof import("./runner").runAgent;

    const p = params(run, { messages });
    broker.startRun(p);
    await tick();

    const received: AgentEvent[] = [];
    broker.subscribe(p.workspaceId, p.conversationId, (e) => received.push(e))?.replay.forEach((e) => received.push(e));
    expect(received).toContainEqual(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining('no model selected for provider "deepseek"'),
      }),
    );
    // The stream has to be closed too: without `done` a subscriber waits on a run that is over.
    expect(received.at(-1)).toEqual({ type: "done" });
    expect(messagesToTranscript(messages).at(-1)?.role).toBe("error");
    expect(p.onRunError).toHaveBeenCalled();
  });

  it("reports a run that returns without ever finishing, keeping it distinct from a failure", async () => {
    const messages = [new HumanMessage("go")] as BaseMessage[];
    // Ends without `done` and without an error — nothing else in the broker claims this run.
    const run = async function* () {
      yield { type: "token", content: "half an answer" } as AgentEvent;
    } as unknown as typeof import("./runner").runAgent;

    const p = params(run, { messages });
    broker.startRun(p);
    await tick();

    expect(messagesToTranscript(messages).at(-1)).toEqual({
      role: "error",
      content: "This run ended without finishing and without reporting why.",
    });
  });
});
