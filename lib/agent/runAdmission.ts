// A run's place under the execution ceiling: waiting for it, being refused it, holding it and giving it back.
// Shared by runs the broker drives and runs driven from elsewhere, so both follow one rule.
import { createLogger } from "../infra/logger";
import { getContainers } from "../infra/services";
import { finishUsageSession } from "@/lib/usage/record";
import type { SessionOrigin, SessionStatus } from "@/lib/usage/types";
import type { ExecutionCapacityGate, ExecutionCapacitySnapshot, ExecutionSlot } from "./executionCapacity";
import { emitTo, type RunSession } from "./runSession";

const log = createLogger("runBroker");

/** What every log line about a run carries. */
export interface RunIdentity {
  sessionId: string;
  workspaceId: string;
  conversationId: string;
  origin: SessionOrigin;
}

/** Queues for a place, shown to whoever watches. Null once the wait is over or `signal` aborts. */
export async function waitForPlace(
  session: RunSession,
  capacity: ExecutionCapacityGate,
  signal: AbortSignal,
): Promise<ExecutionSlot | null> {
  emitTo(session, { type: "queued", waiting: true });
  const slot = await capacity.acquire(signal);
  if (slot) emitTo(session, { type: "queued", waiting: false });
  return slot;
}

export function logRefusal(
  { workspaceId, conversationId, origin }: RunIdentity,
  snapshot: ExecutionCapacitySnapshot,
  message: string,
  details: { waitedMs?: number } = {},
): void {
  log.warn(
    {
      event: "agent_execution_capacity_reached",
      outcome: "run_not_started",
      workspaceId,
      conversationId,
      origin,
      activeAgentRuns: snapshot.active,
      maxAgentRuns: snapshot.limit,
      ...details,
    },
    message,
  );
}

/** Logs the refusal of a run that never started, and closes its usage session. */
export function refuseRun(run: RunIdentity, snapshot: ExecutionCapacitySnapshot, message: string): void {
  logRefusal(run, snapshot, message);
  finishUsageSession(run.sessionId, "failed", {
    code: "CAPACITY_REACHED",
    message: "The agent execution capacity was reached before this session could start.",
  });
}

// Keeps the container warm for the whole run (paired with leavePlace), so a long model turn between tool calls
// can never let the idle reaper stop it mid-run.
export function takePlace(
  run: RunIdentity,
  capacity: ExecutionCapacityGate,
  details: { waitedMs: number; maxIterations?: number; maxRunMinutes?: number },
): void {
  const { active, limit } = capacity.snapshot();
  log.info(
    {
      event: "agent_run_started",
      outcome: "run_started",
      ...run,
      ...details,
      activeAgentRuns: active,
      maxAgentRuns: limit,
    },
    "agent run started",
  );
  getContainers().noteRunStart(run.workspaceId);
}

/** Frees the place and hands the container back to the task-aware idle reaper. */
export function leavePlace(slot: ExecutionSlot, workspaceId: string): void {
  slot.release();
  getContainers().noteRunEnd(workspaceId);
}

export function logCompletion(
  run: RunIdentity,
  { active, limit }: ExecutionCapacitySnapshot,
  details: { status: SessionStatus; durationMs: number },
): void {
  log.info(
    {
      event: "agent_run_completed",
      outcome: "run_ended",
      ...run,
      ...details,
      activeAgentRuns: active,
      maxAgentRuns: limit,
    },
    "agent run completed",
  );
}
