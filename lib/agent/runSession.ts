// The live side of a run: its events, buffered and fanned out to whoever watches, under one (workspace,
// conversation) key. Who may start a run is runAdmission.ts; what it does is runBroker.ts.
import { publish as publishAppEvent } from "../infra/realtime/eventHub";
import { broadcastToWorkspace } from "../infra/realtime/wsHub";
import { createLogger } from "../infra/logger";
import type { AgentEvent } from "./runner";

const log = createLogger("runBroker");

export type Subscriber = (event: AgentEvent) => void;

export interface RunSession {
  workspaceId: string;
  conversationId: string;
  userInput: string;
  buffer: AgentEvent[];
  subscribers: Set<Subscriber>;
  abort: AbortController;
  status: "running" | "done";
}

// How long a finished run lingers so a client that reconnects right at the end still replays the
// final events before the session is evicted.
const DONE_LINGER_MS = 30_000;

const g = global as typeof global & { _runBroker?: Map<string, RunSession> };
if (!g._runBroker) g._runBroker = new Map();
const sessions = g._runBroker;

const key = (workspaceId: string, conversationId: string) => `${workspaceId}::${conversationId}`;

/** The conversation's run, still going or just finished. */
export const findSession = (workspaceId: string, conversationId: string): RunSession | undefined =>
  sessions.get(key(workspaceId, conversationId));

export const runningSessions = (): RunSession[] => [...sessions.values()].filter((s) => s.status === "running");

/** Not visible to anyone until openSession. */
export function createSession(workspaceId: string, conversationId: string, userInput: string): RunSession {
  return {
    workspaceId,
    conversationId,
    userInput,
    buffer: [],
    subscribers: new Set(),
    abort: new AbortController(),
    status: "running",
  };
}

// Registers the run, then tells VS Code and every app tab on the workspace, by ids only: the tab showing it
// reloads and follows the run.
export function openSession(session: RunSession): void {
  const { workspaceId, conversationId } = session;
  sessions.set(key(workspaceId, conversationId), session);
  publishAppEvent({ type: "run_started", workspaceId, conversationId });
  try {
    broadcastToWorkspace(workspaceId, JSON.stringify({ type: "run_started", conversationId }));
  } catch (err) {
    // Best-effort hint, called after the session is registered: a closed tab must never strand the run.
    log.debug({ err, workspaceId, conversationId }, "run_started broadcast failed");
  }
}

/** Buffers one event for late subscribers and hands it to the current ones. */
export function emitTo(session: RunSession, event: AgentEvent): void {
  session.buffer.push(event);
  for (const sub of session.subscribers) {
    try {
      sub(event);
    } catch (err) {
      log.warn({ err }, "subscriber threw");
    }
  }
}

/** Announces the end of a run already marked done, and evicts it after a while. */
export function closeSession(session: RunSession): void {
  const { workspaceId, conversationId } = session;
  const k = key(workspaceId, conversationId);
  publishAppEvent({ type: "run_ended", workspaceId, conversationId });
  setTimeout(() => {
    // Only evict if no newer run took this slot.
    if (sessions.get(k) === session) sessions.delete(k);
  }, DONE_LINGER_MS);
}
