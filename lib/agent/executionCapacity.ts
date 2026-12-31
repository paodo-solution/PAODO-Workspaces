import { AppError } from "@/lib/errors/appError";
import { globalSingleton } from "@/lib/infra/globalSingleton";
import { hasMemoryRoom } from "@/lib/infra/hostMemory";
import { MAX_WAITING_AGENT_RUNS, PLACE_WAIT_MS } from "@/lib/infra/limits";
import { Slots } from "@/lib/infra/slots";

export const DEFAULT_MAX_CONCURRENT_AGENT_RUNS = 10;

export interface ExecutionCapacitySnapshot {
  active: number;
  limit: number;
  available: number;
  atCapacity: boolean;
}

export interface ExecutionSlot {
  release(): void;
}

export interface ExecutionCapacityGate {
  tryAcquire(): ExecutionSlot | null;
  /** Waits for a slot; null once the wait is over or `signal` aborts. */
  acquire(signal?: AbortSignal): Promise<ExecutionSlot | null>;
  /** Whether as many runs already wait as may, so the next is refused at once. */
  queueFull(): boolean;
  snapshot(): ExecutionCapacitySnapshot;
}

export function parseExecutionCapacity(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_MAX_CONCURRENT_AGENT_RUNS;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCURRENT_AGENT_RUNS;
}

/** Process-wide ceiling on active agent loops; past it a run waits its turn. */
export class ExecutionCapacity implements ExecutionCapacityGate {
  private readonly slots: Slots;

  constructor(
    readonly limit: number,
    private readonly maxWaiting = MAX_WAITING_AGENT_RUNS,
    hasRoom?: () => boolean,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("execution capacity must be a positive integer");
    this.slots = new Slots(limit, hasRoom);
  }

  tryAcquire(): ExecutionSlot | null {
    return this.slots.tryAcquire() ? this.slot() : null;
  }

  async acquire(signal?: AbortSignal): Promise<ExecutionSlot | null> {
    return (await this.slots.acquire(PLACE_WAIT_MS, signal)) ? this.slot() : null;
  }

  queueFull(): boolean {
    return this.slots.waiting >= this.maxWaiting;
  }

  private slot(): ExecutionSlot {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.slots.release();
      },
    };
  }

  snapshot(): ExecutionCapacitySnapshot {
    const active = this.slots.inUse;
    return {
      active,
      limit: this.limit,
      available: Math.max(0, this.limit - active),
      atCapacity: active >= this.limit,
    };
  }
}

export const executionCapacity = globalSingleton(
  "agentExecutionCapacity",
  () =>
    new ExecutionCapacity(parseExecutionCapacity(process.env.MAX_CONCURRENT_AGENT_RUNS), undefined, () =>
      hasMemoryRoom(),
    ),
);

export function executionCapacityMessage(snapshot: ExecutionCapacitySnapshot): string {
  // Refused with places left: the memory reserve is what held it back.
  const memory = snapshot.atCapacity ? "" : " and the server is low on memory";
  return (
    `Execution capacity reached: ${snapshot.active}/${snapshot.limit} agent runs are active${memory}. ` +
    "This request was not started. Try again when another run finishes."
  );
}

/** What the refused caller was about to run; exposed in `details` and, where callers need it, typed. */
export interface ExecutionCapacityContext {
  workspaceId?: string;
  conversationId?: string;
  origin?: string;
}

export class ExecutionCapacityReachedError extends AppError {
  /** The conversation the refused run targeted, so a caller can point at it without parsing `details`. */
  readonly conversationId: string | undefined;

  constructor(snapshot: ExecutionCapacitySnapshot, context: ExecutionCapacityContext = {}) {
    super("CAPACITY_REACHED", executionCapacityMessage(snapshot), { ...snapshot, ...context });
    this.name = "ExecutionCapacityReachedError";
    this.conversationId = context.conversationId;
  }
}
