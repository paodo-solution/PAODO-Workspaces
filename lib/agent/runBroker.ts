// Runs outlive HTTP requests: one detached run per (workspace, conversation), its events buffered and fanned
// out, so a late subscriber replays then follows live. Only stop() ends a run; history is saved at run end.
import { HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { runAgent, type AgentEvent } from "./runner";
import type { RunAgentOptions } from "./runner";
import { noteRunError } from "./messageSerialization";
import { getStore, getContainers, getVersioning } from "../infra/services";
import { finishUsageSession, recordRunError, recordTurnUsage, startUsageSession } from "@/lib/usage/record";
import type { RunErrorRecord, SessionOrigin, SessionStatus } from "@/lib/usage/types";
import { contentToParagraphs } from "@/lib/transcript/content";
import * as conversations from "@/lib/conversations/store";
import { createLogger } from "../infra/logger";
import { createWorkspaceRunTimeout, USER_STOPPED_CONVERSATION_MESSAGE, type WorkspaceRunTimeout } from "./runTimeout";
import {
  executionCapacity,
  executionCapacityMessage,
  ExecutionCapacityReachedError,
  type ExecutionCapacityGate,
  type ExecutionCapacitySnapshot,
} from "./executionCapacity";
import {
  leavePlace,
  logCompletion,
  logRefusal,
  refuseRun,
  takePlace,
  waitForPlace,
  type RunIdentity,
} from "./runAdmission";
import {
  closeSession,
  createSession,
  emitTo,
  findSession,
  openSession,
  runningSessions,
  type Subscriber,
} from "./runSession";

const log = createLogger("runBroker");

type AgentRunStatus = SessionStatus;

function statusFromEvent(current: AgentRunStatus, event: AgentEvent): AgentRunStatus {
  if (event.type === "limit_reached") return "limit_reached";
  if (event.type !== "error") return current;
  if (event.code === "TIMEOUT") return "timeout";
  if (event.code === "CANCELLED") return "cancelled";
  return "failed";
}

export interface StartRunParams {
  workspaceId: string;
  workspaceName: string;
  workspaceDir: string;
  conversationId: string;
  /** The conversation's live history (system prompt already set). The runner appends to it. */
  messages: BaseMessage[];
  userInput: string;
  maxIterations: number;
  maxRunMinutes: number;
  /** Explicit initiation path for dashboard provenance. */
  origin?: SessionOrigin;
  // Test seams — production defaults wire the real runner, services, usage, and persistence.
  run?: typeof runAgent;
  runOptions?: Partial<RunAgentOptions>;
  onTurnUsage?: (sessionId: string, event: Extract<AgentEvent, { type: "turn_usage" }>) => void;
  onRunError?: (sessionId: string, error: RunErrorRecord) => void;
  onPersist?: () => void;
  /** Test seam; production uses the process-wide execution ceiling. */
  capacity?: ExecutionCapacityGate;
}

// Start a run for a conversation, or report that one is already running. It proceeds in the background whoever
// is subscribed, waiting for a place first when PAODO is full; `capacityReached` means too many already wait.
export function startRun(params: StartRunParams): {
  alreadyRunning: boolean;
  capacityReached?: ExecutionCapacitySnapshot;
} {
  if (isRunning(params.workspaceId, params.conversationId)) return { alreadyRunning: true };

  const session = createSession(params.workspaceId, params.conversationId, params.userInput);
  const run = params.run ?? runAgent;
  const sessionId = crypto.randomUUID();
  const origin = params.origin ?? "chat";
  const identity: RunIdentity = {
    sessionId,
    workspaceId: params.workspaceId,
    conversationId: params.conversationId,
    origin,
  };
  const recordUsage = params.onTurnUsage ?? ((sid, event) => recordTurnUsage(sid, event));
  const recordError = params.onRunError ?? ((sid, error) => recordRunError(sid, error));
  const persist = params.onPersist ?? (() => conversations.persist(params.workspaceId, params.conversationId));

  const leading = params.messages[0];
  const systemPrompt = leading?._getType() === "system" ? contentToParagraphs(leading.content) : "";
  startUsageSession({
    id: sessionId,
    workspaceId: params.workspaceId,
    workspaceName: params.workspaceName,
    conversationId: params.conversationId,
    origin,
    userInput: params.userInput,
    systemPrompt,
  });
  const capacity = params.capacity ?? executionCapacity;
  let executionSlot = capacity.tryAcquire();
  if (!executionSlot && capacity.queueFull()) {
    const snapshot = capacity.snapshot();
    refuseRun(identity, snapshot, "agent run rejected at execution capacity");
    return { alreadyRunning: false, capacityReached: snapshot };
  }
  openSession(session);
  let startedAt = Date.now();
  // Set once the run has its place, so the wait does not count against the workspace's time limit.
  let runTimeout: WorkspaceRunTimeout | null = null;
  const didTimeout = () => runTimeout?.didTimeout() ?? false;

  // Detached: not awaited, not tied to any request. Errors are surfaced as events by runAgent.
  void (async () => {
    let sentDone = false;
    let recordedError = false;
    let terminalStatus: AgentRunStatus = "success";
    const emit = (event: AgentEvent) => emitTo(session, event);
    // `done` is held back and emitted in the finally, once the run is over and persisted: a client that
    // sends again on `done` (the chat composer re-enables) must not find the run still closing and get a 409.
    const publish = (event: AgentEvent) => {
      terminalStatus = statusFromEvent(terminalStatus, event);
      if (event.type === "done") {
        sentDone = true;
        return;
      }
      emit(event);
      if (event.type === "turn_usage") recordUsage(sessionId, event);
      if (event.type === "error" && !recordedError) {
        recordedError = true;
        recordError(sessionId, { code: event.code, message: event.message });
        // Also onto the history persisted below, so the reason is still there when the conversation
        // is re-opened — or opened for the first time, for a run started through the API.
        noteRunError(params.messages, event.message);
      }
    };
    const publishTimeout = () => {
      if (sentDone) return;
      terminalStatus = "timeout";
      log.warn(
        {
          event: "agent_run_timed_out",
          outcome: "run_ended",
          sessionId,
          conversationId: params.conversationId,
          workspaceId: params.workspaceId,
          origin,
          maxRunMinutes: params.maxRunMinutes,
          durationMs: Date.now() - startedAt,
        },
        "agent run timed out",
      );
      publish({ type: "error", code: "TIMEOUT", message: runTimeout?.error.message ?? "Run timed out." });
      publish({ type: "done" });
    };
    const publishRefusal = () => {
      const snapshot = capacity.snapshot();
      logRefusal(identity, snapshot, "agent run refused: no place freed up in time", {
        waitedMs: Date.now() - startedAt,
      });
      publish({ type: "error", code: "CAPACITY_REACHED", message: executionCapacityMessage(snapshot) });
      publish({ type: "done" });
    };
    const publishUserStop = () => {
      if (sentDone) return;
      terminalStatus = "cancelled";
      log.info(
        {
          event: "agent_run_cancelled",
          outcome: "run_ended",
          sessionId,
          conversationId: params.conversationId,
          workspaceId: params.workspaceId,
          origin,
          durationMs: Date.now() - startedAt,
        },
        "agent run cancelled by user",
      );
      publish({ type: "error", code: "CANCELLED", message: USER_STOPPED_CONVERSATION_MESSAGE });
      publish({ type: "done" });
    };
    // Covers throws before runAgent's loop (config load, model build), which would otherwise leave the stream
    // open with no error and no `done`, on an apparently ignored prompt.
    const publishFailure = (message: string, status: AgentRunStatus = "failed") => {
      if (sentDone) return;
      publish({ type: "error", message });
      publish({ type: "done" });
      // After the publishes: an uncoded error event would otherwise mark every one of these "failed".
      terminalStatus = status;
    };

    try {
      executionSlot ??= await waitForPlace(session, capacity, session.abort.signal);
      if (executionSlot) {
        const waitedMs = Date.now() - startedAt;
        startedAt = Date.now();
        takePlace(identity, capacity, {
          waitedMs,
          maxIterations: params.maxIterations,
          maxRunMinutes: params.maxRunMinutes,
        });
        runTimeout = createWorkspaceRunTimeout(
          { id: params.workspaceId, name: params.workspaceName, maxRunMinutes: params.maxRunMinutes },
          [session.abort.signal, params.runOptions?.signal],
        );
      } else {
        // The runner never got the prompt, so the history keeps it here, above the reason it did not run.
        params.messages.push(new HumanMessage(params.userInput));
        if (!session.abort.signal.aborted) publishRefusal();
        return;
      }
      const runOptions: RunAgentOptions = {
        maxIterations: params.maxIterations,
        store: getStore(),
        containers: getContainers(),
        versioning: getVersioning(),
        ...params.runOptions,
        // A caller cannot replace the cache scope: it must follow the persisted history being sent.
        conversationId: params.conversationId,
        signal: runTimeout.signal,
      };
      for await (const event of run(
        params.messages,
        params.userInput,
        params.workspaceDir,
        params.workspaceId,
        runOptions,
      )) {
        // Replace provider-specific abort errors with one stable workspace timeout event.
        if (didTimeout() && event.type === "error") continue;
        if (didTimeout() && event.type === "done") {
          publishTimeout();
          break;
        }
        // Explicit Stop uses the same low-level AbortSignal as provider cancellation. Hide the
        // provider's AbortError and expose one stable, user-facing explanation instead.
        if (session.abort.signal.aborted && event.type === "error") continue;
        if (session.abort.signal.aborted && event.type === "done") {
          publishUserStop();
          break;
        }
        publish(event);
        if (event.type === "done") break;
      }
    } catch (err) {
      if (didTimeout()) {
        terminalStatus = "timeout";
      } else if (session.abort.signal.aborted) {
        terminalStatus = "cancelled";
      } else {
        log.error(
          {
            event: "detached_agent_run_failed",
            outcome: "run_ended",
            err,
            workspaceId: params.workspaceId,
            conversationId: params.conversationId,
          },
          "detached run failed",
        );
        publishFailure(
          `This run stopped on an unexpected error and could not continue: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      if (didTimeout() && !sentDone) publishTimeout();
      else if (session.abort.signal.aborted && !sentDone) publishUserStop();
      // A run that returned without `done` and without an error: nothing above claimed it, so it
      // would otherwise be recorded as `incomplete` and shown as nothing at all.
      else if (!sentDone) {
        log.error(
          {
            event: "agent_run_ended_incomplete",
            outcome: "run_ended",
            workspaceId: params.workspaceId,
            conversationId: params.conversationId,
          },
          "run ended without finishing",
        );
        publishFailure("This run ended without finishing and without reporting why.", "incomplete");
      }
      runTimeout?.dispose();
      session.status = "done";
      if (executionSlot) leavePlace(executionSlot, params.workspaceId);
      const capacityAtEnd = capacity.snapshot();
      try {
        persist();
      } catch (err) {
        log.error(
          {
            event: "conversation_run_persist_failed",
            outcome: "run_history_not_persisted",
            err,
            workspaceId: params.workspaceId,
            conversationId: params.conversationId,
          },
          "persist on run end failed",
        );
      }
      // No await since `status = "done"`: a subscriber sees either a running run or `done` in its replay.
      emit({ type: "done" });
      closeSession(session);
      finishUsageSession(sessionId, terminalStatus);
      logCompletion(identity, capacityAtEnd, { status: terminalStatus, durationMs: Date.now() - startedAt });
    }
  })();

  return { alreadyRunning: false };
}

// A run whose events come from elsewhere: executeSkill drives the callee itself for output validation,
// yet the callee's own tab must still be able to watch it live.
export interface ExternalRun {
  /** Buffer + fan out one event to subscribers, exactly as the detached loop in startRun does. */
  publish: (event: AgentEvent) => void;
  // Mark the run done and schedule eviction. Persist the conversation BEFORE calling this so a
  // client reconnecting at the end replays from consistent committed history.
  finish: (status?: AgentRunStatus) => void;
  // Fires on stop(). The producer must pass it to the callee's runner, or Stop on the callee's tab is
  // a no-op.
  signal: AbortSignal;
}

// Null if a run is already live for the conversation; throws when no place frees up. The caller publishes events
// and calls finish() after the whole call. A stop while waiting returns the run with `signal` aborted.
export async function startExternalRun(
  workspaceId: string,
  conversationId: string,
  userInput: string,
  opts: {
    sessionId?: string;
    workspaceName?: string;
    origin?: SessionOrigin;
    systemPrompt?: string;
    capacity?: ExecutionCapacityGate;
    /** The caller's own Stop or timeout: it ends the wait for a place. */
    callerSignal?: AbortSignal;
  } = {},
): Promise<ExternalRun | null> {
  if (isRunning(workspaceId, conversationId)) return null;

  const session = createSession(workspaceId, conversationId, userInput);
  const sessionId = opts.sessionId ?? crypto.randomUUID();
  const origin = opts.origin ?? "agent";
  const identity: RunIdentity = { sessionId, workspaceId, conversationId, origin };
  startUsageSession({
    id: sessionId,
    workspaceId,
    workspaceName: opts.workspaceName ?? workspaceId,
    conversationId,
    origin,
    userInput,
    systemPrompt: opts.systemPrompt ?? "",
  });
  const capacity = opts.capacity ?? executionCapacity;
  const refuse = (): never => {
    const snapshot = capacity.snapshot();
    refuseRun(identity, snapshot, "external agent run refused at execution capacity");
    throw new ExecutionCapacityReachedError(snapshot, { workspaceId, conversationId, origin });
  };
  let executionSlot = capacity.tryAcquire();
  if (!executionSlot && capacity.queueFull()) refuse();
  openSession(session);
  const signal = opts.callerSignal ? AbortSignal.any([session.abort.signal, opts.callerSignal]) : session.abort.signal;
  const close = () => {
    session.status = "done";
    closeSession(session);
  };

  const queuedAt = Date.now();
  if (!executionSlot) {
    executionSlot = await waitForPlace(session, capacity, signal);
    if (!executionSlot && !signal.aborted) {
      emitTo(session, {
        type: "error",
        code: "CAPACITY_REACHED",
        message: executionCapacityMessage(capacity.snapshot()),
      });
      emitTo(session, { type: "done" });
      close();
      refuse();
    }
  }
  const startedAt = Date.now();
  let terminalStatus: AgentRunStatus = "success";
  if (executionSlot) takePlace(identity, capacity, { waitedMs: startedAt - queuedAt });

  return {
    publish: (event) => {
      terminalStatus = statusFromEvent(terminalStatus, event);
      emitTo(session, event);
    },
    finish: (status) => {
      if (session.status === "done") return;
      close();
      if (executionSlot) leavePlace(executionSlot, workspaceId);
      const capacityAtEnd = capacity.snapshot();
      if (status) terminalStatus = status;
      if (!session.buffer.some((event) => event.type === "done") && terminalStatus === "success") {
        terminalStatus = "incomplete";
      }
      finishUsageSession(sessionId, terminalStatus);
      logCompletion(identity, capacityAtEnd, { status: terminalStatus, durationMs: Date.now() - startedAt });
    },
    signal: session.abort.signal,
  };
}

export interface Subscription {
  /** Every event so far — re-emit these first, then live events arrive via the callback. */
  replay: AgentEvent[];
  /** The message that started this run, for rendering the user's bubble on reconnect. */
  userInput: string;
  status: "running" | "done";
  unsubscribe: () => void;
}

// Attach to a run. Returns null if no run exists for this conversation. The replay snapshot and the
// subscriber registration happen in one synchronous step, so no event can slip through the gap.
export function subscribe(workspaceId: string, conversationId: string, cb: Subscriber): Subscription | null {
  const session = findSession(workspaceId, conversationId);
  if (!session) return null;
  const replay = [...session.buffer];
  session.subscribers.add(cb);
  return {
    replay,
    userInput: session.userInput,
    status: session.status,
    unsubscribe: () => session.subscribers.delete(cb),
  };
}

export function isRunning(workspaceId: string, conversationId: string): boolean {
  return findSession(workspaceId, conversationId)?.status === "running";
}

/** The in-flight run's starting message, so a reconnecting client can render the user's bubble. */
export function peekUserInput(workspaceId: string, conversationId: string): string | null {
  const session = findSession(workspaceId, conversationId);
  return session && session.status === "running" ? session.userInput : null;
}

/** Conversation ids with a currently-running agent, for annotating the conversation list. */
export function runningConversationIds(workspaceId: string): string[] {
  return runningSessions()
    .filter((session) => session.workspaceId === workspaceId)
    .map((session) => session.conversationId);
}

/** Every running conversation across workspaces, for a client that just connected to the change events. */
export function runningConversations(): Array<{ workspaceId: string; conversationId: string }> {
  return runningSessions().map(({ workspaceId, conversationId }) => ({ workspaceId, conversationId }));
}

/** Explicit stop: aborts the run, which the runner observes and exits cleanly (history stays valid). */
export function stop(workspaceId: string, conversationId: string): boolean {
  const session = findSession(workspaceId, conversationId);
  if (!session || session.status !== "running") return false;
  session.abort.abort();
  return true;
}
