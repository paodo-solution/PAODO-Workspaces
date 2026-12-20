// Which workspaces have an agent running right now. Kept out of node data so a run starting or
// ending never touches the document the editor saves.
import { createContext, useContext } from "react";

export const NO_RUNNING: ReadonlySet<string> = new Set();

export const RunningWorkspacesContext = createContext<ReadonlySet<string>>(NO_RUNNING);

export const useIsWorkspaceRunning = (workspaceId: string) => useContext(RunningWorkspacesContext).has(workspaceId);

/** What app/api/workspace-graph/running sends. */
export type RunEvent =
  | { type: "ready"; running: Array<{ workspaceId: string; conversationId: string }> }
  | { type: "run_started" | "run_ended"; workspaceId: string; conversationId: string };

/** Running conversation ids by workspace: a workspace stays running while any of its conversations does. */
export type RunningRuns = Map<string, Set<string>>;

export function parseRunEvent(data: string): RunEvent | null {
  try {
    const event = JSON.parse(data) as RunEvent;
    if (event.type === "ready") return Array.isArray(event.running) ? event : null;
    if (event.type === "run_started" || event.type === "run_ended") return event;
  } catch {
    /* not ours */
  }
  return null;
}

/** Updates `runs` in place; `ready` replaces everything, as it follows a (re)connect. */
export function applyRunEvent(runs: RunningRuns, event: RunEvent): void {
  if (event.type === "ready") {
    runs.clear();
    for (const run of event.running) applyRunEvent(runs, { type: "run_started", ...run });
    return;
  }
  const conversations = runs.get(event.workspaceId) ?? new Set<string>();
  if (event.type === "run_started") conversations.add(event.conversationId);
  else conversations.delete(event.conversationId);
  if (conversations.size > 0) runs.set(event.workspaceId, conversations);
  else runs.delete(event.workspaceId);
}

/** Waits before reopening a stream the browser gave up on (an HTTP error): quick at first, then every 30 s. */
export const RETRY_MS = [1_000, 5_000, 15_000, 30_000];
/** EventSource.CLOSED, spelled out so this file runs where EventSource does not exist. */
const CLOSED = 2;

/** The part of an EventSource the feed uses, so tests can hand it a fake. */
export interface RunSource {
  readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((message: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  close(): void;
}

// Follows the run stream: no connection means no dots, since a run may end unseen, and a stream the browser
// will not retry on its own is reopened with growing delays. `onChange` gets the same map each time.
export function followRunning(open: () => RunSource, onChange: (runs: RunningRuns) => void) {
  const runs: RunningRuns = new Map();
  let source: RunSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;

  const forget = () => {
    if (runs.size === 0) return;
    runs.clear();
    onChange(runs);
  };
  const start = () => {
    if (source || retry) return;
    const current = open();
    source = current;
    current.onopen = () => {
      failures = 0;
    };
    current.onmessage = (message) => {
      const event = parseRunEvent(message.data);
      if (!event) return;
      applyRunEvent(runs, event);
      onChange(runs);
    };
    current.onerror = () => {
      forget();
      if (current.readyState !== CLOSED) return;
      current.close();
      source = null;
      const delay = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
      retry = setTimeout(() => {
        retry = null;
        start();
      }, delay);
    };
  };
  const stop = () => {
    if (retry) clearTimeout(retry);
    retry = null;
    source?.close();
    source = null;
    forget();
  };
  return { start, stop };
}

/** The running workspace ids, reusing `previous` when they have not changed so nothing re-renders. */
export function runningIds(previous: ReadonlySet<string>, runs: RunningRuns): ReadonlySet<string> {
  if (previous.size === runs.size && [...runs.keys()].every((id) => previous.has(id))) return previous;
  return runs.size === 0 ? NO_RUNNING : new Set(runs.keys());
}
