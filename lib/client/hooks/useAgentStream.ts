// Chat transcript for one conversation: send and re-attach share one SSE core, shaped by ./agentTranscript.
// The server owns the run, so leaving only detaches this viewer; stop() ends it for everyone.
"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import type { ChatEvent } from "@/lib/transcript/chatEvent";
import { parseSseStream } from "@/lib/client/sse";
import {
  type Message,
  type TranscriptState,
  emptyTranscript,
  applyDiscreteEvent,
  upsertAssistantText,
  upsertReasoningText,
  markAllToolsDone,
  appendDisconnected,
  clearDisconnected,
  emptyLoopTokenUsage,
  foldTurnUsageForChat,
} from "../agentTranscript";

export type { Message };

interface Options {
  onTurnComplete?: () => void;
}

// ok = closed after `done`; aborted = viewer left on purpose; dropped = connection died but the run likely
// continues (reconnect, don't report failure); failed = the request never landed.
type StreamOutcome = "ok" | "aborted" | "dropped" | "failed";

// Pause before each reconnect attempt. A dropped viewer is usually a blip (proxy idle-drop, wifi
// switch, laptop wake), so back off briefly and rebuild rather than failing the turn outright.
const RECONNECT_DELAYS_MS = [2_000, 4_000, 8_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Streaming deltas repaint on this interval rather than every animation frame. A repaint re-renders
// the whole live message, so frame rate costs far more than it buys; 20/s still reads as streaming.
const STREAM_FLUSH_MS = 50;

/** A rate-limit wait in progress, surfaced in place of the thinking bubble. */
export interface PacedState {
  provider: string;
  model: string;
  waitMs: number;
  queueDepth: number;
  /** When the wait is expected to end, so the row can count down instead of showing a frozen number. */
  endsAt: number;
}

interface ConversationSnapshot {
  transcript: Message[];
  running: boolean;
  userInput: string | null;
}

export function useAgentStream(workspaceId: string, conversationId: string | null, { onTurnComplete }: Options = {}) {
  const [historyLoading, setHistoryLoading] = useState(!!conversationId);
  const [historyError, setHistoryError] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [streaming, setStreaming] = useState(false);
  // Folded into `streaming` so the composer stays disabled between reconnects; a message sent then would 409.
  const [reconnecting, setReconnecting] = useState(false);
  const [pendingTools, setPendingTools] = useState(0);
  // Why the run has gone quiet, when it has. Transient state rather than a transcript entry: a
  // 30-turn run on a throttled model would otherwise leave 30 permanent notices behind it.
  const [paced, setPaced] = useState<PacedState | null>(null);
  // Waiting for a free place: the run has not started yet.
  const [queued, setQueued] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // Bumped by detach() so an in-flight reconnect loop can tell that the viewer moved on (tab
  // switch, conversation change) and stop rebuilding a transcript nobody is looking at.
  const genRef = useRef(0);
  const pendingTokenRef = useRef<string | null>(null);
  const pendingReasoningRef = useRef<string | null>(null);
  const tokenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reasoningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A paced notice covers only the admission wait: past its deadline, fall back to the thinking indicator
  // even before the first token. A newer notice gets its own timer.
  useEffect(() => {
    if (!paced) return;
    const timer = setTimeout(
      () => setPaced((current) => (current === paced ? null : current)),
      Math.max(0, paced.endsAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [paced]);

  // Single source of truth for the rendered transcript; setMessages only mirrors it for rendering.
  const transcriptRef = useRef<TranscriptState>(emptyTranscript());
  const commit = useCallback((next: TranscriptState) => {
    transcriptRef.current = next;
    setMessages(next.messages);
  }, []);

  const onTurnCompleteRef = useRef(onTurnComplete);
  useEffect(() => {
    onTurnCompleteRef.current = onTurnComplete;
  });

  // Replace the whole transcript with a loaded conversation's saved history.
  const hydrate = useCallback(
    (loaded: Message[]) => {
      commit({ messages: loaded });
      setHistoryLoading(false);
      setHistoryError(false);
    },
    [commit],
  );

  const reset = useCallback(() => {
    commit(emptyTranscript());
  }, [commit]);

  const flushToken = useCallback(() => {
    const content = pendingTokenRef.current;
    if (content === null) return;
    pendingTokenRef.current = null;
    commit({ ...transcriptRef.current, messages: upsertAssistantText(transcriptRef.current.messages, content) });
  }, [commit]);

  const flushReasoning = useCallback(() => {
    const content = pendingReasoningRef.current;
    if (content === null) return;
    pendingReasoningRef.current = null;
    commit({ ...transcriptRef.current, messages: upsertReasoningText(transcriptRef.current.messages, content) });
  }, [commit]);

  // One pending repaint at a time. A direct flush (tool_start, turn_usage) empties the buffer, so a
  // timer that fires afterwards is a harmless no-op.
  const scheduleTokenFlush = useCallback(() => {
    if (tokenTimerRef.current) return;
    tokenTimerRef.current = setTimeout(() => {
      tokenTimerRef.current = null;
      flushToken();
    }, STREAM_FLUSH_MS);
  }, [flushToken]);

  const scheduleReasoningFlush = useCallback(() => {
    if (reasoningTimerRef.current) return;
    reasoningTimerRef.current = setTimeout(() => {
      reasoningTimerRef.current = null;
      flushReasoning();
    }, STREAM_FLUSH_MS);
  }, [flushReasoning]);

  // Shared SSE pump for both send and attach. `userBubble`, when given, is appended before the
  // stream opens (the user's own message echo).
  const consume = useCallback(
    async (body: object, userBubble?: string): Promise<StreamOutcome> => {
      if (userBubble !== undefined) {
        commit({
          ...transcriptRef.current,
          messages: [...transcriptRef.current.messages, { role: "user", content: userBubble }],
        });
      }
      // Exact usage is known only when a model turn ends. Remember where that turn starts so its
      // completed badge can be inserted above the reasoning/text/tool group it produced.
      let turnStartIndex = transcriptRef.current.messages.length;
      let loopUsage = emptyLoopTokenUsage();
      setStreaming(true);

      let assistantContent = "";
      let reasoningContent = "";
      let wasAborted = false;
      let outcome: StreamOutcome = "ok";

      const controller = new AbortController();
      try {
        abortRef.current = controller;
        const res = await fetch(`/api/workspaces/${workspaceId}/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          // 409 means a run is already in progress for this conversation — not an error worth
          // showing. Capacity is an expected refusal: show its precise message in the chatbot.
          if (res.status === 409) {
            outcome = "ok";
          } else if (res.status === 503) {
            let message: string | null = null;
            try {
              const body = (await res.json()) as { code?: string; error?: string };
              if (body.code === "CAPACITY_REACHED") {
                message =
                  body.error ??
                  "Execution capacity reached. This request was not started; try again when another run finishes.";
              }
            } catch {
              // An intermediary may have replaced the JSON response; treat that as unreachable.
            }
            if (message) {
              commit({
                ...transcriptRef.current,
                messages: [...transcriptRef.current.messages, { role: "error", content: message }],
              });
              outcome = "ok";
            } else {
              outcome = "failed";
            }
          } else {
            // The request never landed, so there is nothing to resume.
            outcome = "failed";
          }
          return outcome;
        }

        for await (const event of parseSseStream<ChatEvent>(res.body)) {
          if (event.type === "token") {
            // Reasoning still buffered must land before the text bubble opens: flushed later, it would open a second
            // reasoning block below the text, and the text after it a second bubble.
            flushReasoning();
            assistantContent += event.content;
            setPaced(null);
            pendingTokenRef.current = assistantContent;
            scheduleTokenFlush();
          } else if (event.type === "reasoning") {
            reasoningContent += event.content;
            // Mistral often reasons before emitting prose or a tool call. That is real provider
            // activity, so a completed rate-limit countdown must not remain on screen over it.
            setPaced(null);
            pendingReasoningRef.current = reasoningContent;
            scheduleReasoningFlush();
          } else if (event.type === "paced") {
            // Never committed to the transcript — it describes right now, and the next real event
            // means the wait is over.
            setPaced({
              provider: event.provider,
              model: event.model,
              waitMs: event.waitMs,
              queueDepth: event.queueDepth,
              endsAt: Date.now() + event.waitMs,
            });
          } else if (event.type === "queued") {
            setQueued(event.waiting);
          } else if (event.type === "tool_start") {
            // Network events can beat the next scheduled repaint. Commit the model's preamble before
            // adding its tool row so the completed usage badge can precede the whole group.
            flushToken();
            flushReasoning();
            assistantContent = "";
            reasoningContent = "";
            setPaced(null);
            setPendingTools((n) => n + 1);
            commit(applyDiscreteEvent(transcriptRef.current, event));
          } else if (event.type === "tool_result") {
            setPendingTools((n) => Math.max(0, n - 1));
            commit(applyDiscreteEvent(transcriptRef.current, event));
          } else if (event.type === "turn_usage") {
            flushToken();
            flushReasoning();
            const folded = foldTurnUsageForChat(loopUsage, event);
            loopUsage = folded.totals;
            // Tool-selection turns remain visible in the execution dashboard, but chat presents
            // one run total attached only to the final human-readable assistant output.
            if (folded.displayEvent) {
              commit(applyDiscreteEvent(transcriptRef.current, folded.displayEvent, turnStartIndex));
            }
            turnStartIndex = transcriptRef.current.messages.length;
          } else if (event.type === "limit_reached") {
            commit(applyDiscreteEvent(transcriptRef.current, event));
            turnStartIndex = transcriptRef.current.messages.length;
          } else {
            // done and error — pure folds with no hook-side bookkeeping.
            commit(applyDiscreteEvent(transcriptRef.current, event));
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          wasAborted = true;
          outcome = "aborted";
        } else {
          // The feed died, not the run. Leave the transcript untouched and let the caller try to
          // rebuild it — reporting a failure here would be wrong for a run that is still going.
          outcome = "dropped";
        }
      } finally {
        // Reset only if no newer run replaced this hook's controller: a fast-path attach that started
        // a new consume owns abortRef now, while a switch to an idle conversation still resets here.
        if (abortRef.current === controller) {
          if (tokenTimerRef.current) {
            clearTimeout(tokenTimerRef.current);
            tokenTimerRef.current = null;
          }
          if (reasoningTimerRef.current) {
            clearTimeout(reasoningTimerRef.current);
            reasoningTimerRef.current = null;
          }
          flushToken();
          flushReasoning();
          // Finalize any tool row still spinning — on detach the stream is torn down before its
          // tool_result arrives, so without this a tool bubble's spinner would run forever.
          commit({ ...transcriptRef.current, messages: markAllToolsDone(transcriptRef.current.messages) });
          abortRef.current = null;
          setStreaming(false);
          setPendingTools(0);
          setPaced(null);
          setQueued(false);
          if (!wasAborted) onTurnCompleteRef.current?.();
        }
      }
      return outcome;
    },
    [workspaceId, commit, flushToken, flushReasoning, scheduleTokenFlush, scheduleReasoningFlush],
  );

  // The conversation's saved history plus whether a run is still in flight.
  const fetchSnapshot = useCallback(async (): Promise<ConversationSnapshot | null> => {
    if (!conversationId) return null;
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/conversations/${conversationId}`);
      if (!res.ok) return null;
      return (await res.json()) as ConversationSnapshot;
    } catch {
      return null; // still unreachable; the caller decides whether to try again
    }
  }, [workspaceId, conversationId]);

  // Order matters: saved history (pre-run) first, then the broker's replay of the run, so a reconnect
  // never duplicates what is on screen.
  const openSnapshot = useCallback(
    async (snapshot: ConversationSnapshot): Promise<StreamOutcome> => {
      hydrate(snapshot.transcript);
      if (!snapshot.running) return "ok";
      return consume({ conversationId }, snapshot.userInput ?? undefined);
    },
    [hydrate, consume, conversationId],
  );

  // Rebuilds through dropped connections; only a server unreachable after every attempt is an error.
  const runWithRecovery = useCallback(
    async (body: object, userBubble?: string) => {
      const gen = genRef.current;
      let outcome = await consume(body, userBubble);

      for (const delay of RECONNECT_DELAYS_MS) {
        if (outcome !== "dropped" || genRef.current !== gen) break;
        commit({ ...transcriptRef.current, messages: appendDisconnected(transcriptRef.current.messages) });
        setReconnecting(true);
        try {
          await sleep(delay);
          if (genRef.current !== gen) return;
          const snapshot = await fetchSnapshot();
          if (genRef.current !== gen) return;
          if (!snapshot) continue; // server still unreachable — keep the notice up and retry
          outcome = await openSnapshot(snapshot);
        } finally {
          setReconnecting(false);
        }
      }

      if (genRef.current !== gen) return;
      if (outcome === "dropped" || outcome === "failed") {
        commit({
          ...transcriptRef.current,
          messages: [
            ...clearDisconnected(transcriptRef.current.messages),
            { role: "error", content: "Failed to reach server." },
          ],
        });
      }
    },
    [consume, commit, fetchSnapshot, openSnapshot],
  );

  const sendMessage = useCallback(
    async (userMessage: string) => {
      if (!conversationId) return;
      await runWithRecovery({ message: userMessage, conversationId }, userMessage);
    },
    [conversationId, runWithRecovery],
  );

  // Reconnect to a conversation's in-flight run. `userInput` (the message that started it) is
  // echoed as the user bubble since the saved history does not yet include this run.
  const attachLive = useCallback(
    async (userInput?: string | null) => {
      if (!conversationId) return;
      await runWithRecovery({ conversationId }, userInput ?? undefined);
    },
    [conversationId, runWithRecovery],
  );

  // Initial load of a conversation: render its saved history, then watch any in-flight run — with
  // the same drop recovery as every other stream.
  const loadConversation = useCallback(async () => {
    const gen = genRef.current;
    setHistoryLoading(true);
    setHistoryError(false);
    const snapshot = await fetchSnapshot();
    // The viewer may have switched conversations while this was in flight; hydrating now would
    // paint the old conversation's history into the new one.
    if (genRef.current !== gen) return;
    if (!snapshot) {
      setHistoryLoading(false);
      setHistoryError(true);
      return;
    }
    hydrate(snapshot.transcript);
    if (snapshot.running) await runWithRecovery({ conversationId }, snapshot.userInput ?? undefined);
  }, [fetchSnapshot, hydrate, runWithRecovery, conversationId]);

  // A run started elsewhere (VS Code, another tab, the API): reload without the loading state, then follow it.
  // Supersedes any load still in flight, so the run is never attached twice.
  const followRun = useCallback(async () => {
    const gen = ++genRef.current;
    abortRef.current?.abort();
    const snapshot = await fetchSnapshot();
    if (genRef.current !== gen || !snapshot) return;
    hydrate(snapshot.transcript);
    if (snapshot.running) await runWithRecovery({ conversationId }, snapshot.userInput ?? undefined);
  }, [fetchSnapshot, hydrate, runWithRecovery, conversationId]);

  // Detach this viewer (stop reading the stream); the server-side run is unaffected. Bumping the
  // generation also cancels any reconnect loop that is mid-backoff.
  const detach = useCallback(() => {
    genRef.current++;
    abortRef.current?.abort();
  }, []);

  // Stop the run for everyone. The server emits `done` and the stream closes naturally.
  const stop = useCallback(async () => {
    if (!conversationId) return;
    try {
      await fetch(`/api/workspaces/${workspaceId}/conversations/${conversationId}/stop`, { method: "POST" });
    } catch {
      // best-effort; the run will still end on its own terms
    }
  }, [workspaceId, conversationId]);

  return {
    historyLoading,
    historyError,
    messages,
    streaming: streaming || reconnecting,
    pendingTools,
    paced,
    queued,
    sendMessage,
    attachLive,
    loadConversation,
    followRun,
    hydrate,
    reset,
    detach,
    stop,
  };
}
