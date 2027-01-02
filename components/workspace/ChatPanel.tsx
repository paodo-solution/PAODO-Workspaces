// Chat panel — renders the message thread and input bar for agent interaction.
"use client";

import { useState, useRef, useEffect, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { AsyncState } from "@/components/shared/AsyncState";
import TokenUsageLine from "@/components/usage/TokenUsageLine";
import MentionMenu from "@/components/workspace/MentionMenu";
import { useAgentStream, type Message, type PacedState } from "@/lib/client/hooks/useAgentStream";
import { useMentionCandidates } from "@/lib/client/hooks/useMentionCandidates";
import type { TreeNode } from "@/lib/client/hooks/useFileOperations";
import { activeMention, applyMention } from "@/lib/client/mentionQuery";
import { filterMentions } from "@/lib/client/mentionFilter";
import type { InitialConversation } from "@/lib/client/hooks/useConversations";

// Every agent step (reasoning, tool call, rate-limit wait) shares one row: a fixed icon column, then the text,
// so labels line up whatever the icon.
const STEP_ROW = "flex items-start gap-1.5 font-mono text-[12.5px] leading-[1.4] px-0.5";

function StepIcon({ children }: { children: ReactNode }) {
  return <span className="flex-none w-3 h-[1.4em] flex items-center justify-center">{children}</span>;
}

function Spinner() {
  return (
    <span className="inline-block w-2 h-2 border-[1.5px] border-primary-2 border-t-transparent rounded-full animate-[tool-spin_0.7s_linear_infinite]" />
  );
}

// Borrows the tool-row shape on purpose: a rate-limit wait is work being done to us, so it reads as
// a named step rather than a stalled agent. The queue count says "you are behind someone else".
function PacedRow({ provider, endsAt, queueDepth }: PacedState) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [endsAt]);

  const seconds = Math.max(1, Math.round(Math.max(endsAt - now, 0) / 1000));
  const behind = queueDepth > 0 ? `, queued behind ${queueDepth} ${queueDepth === 1 ? "run" : "runs"}` : "";
  return (
    <div className={`${STEP_ROW} text-primary-2 mb-1.5`}>
      <StepIcon>
        <Spinner />
      </StepIcon>
      <span className="min-w-0">
        <b>rate limiting</b>
        <span className="text-text-3">
          {" "}
          waiting on {provider} — about {seconds}s{behind}
        </span>
      </span>
    </div>
  );
}

function QueuedRow() {
  return (
    <div className={`${STEP_ROW} text-primary-2 mb-1.5`}>
      <StepIcon>
        <Spinner />
      </StepIcon>
      <span className="min-w-0">
        <b>waiting for a free place</b>
        <span className="text-text-3"> other agents are running, this one starts as soon as one finishes</span>
      </span>
    </div>
  );
}

const mdComponents: Components = {
  table: ({ node: _n, ...props }) => (
    <div className="table-wrap">
      <table {...props} />
    </div>
  ),
};

const isReasoning = (m: Message) => m.role === "reasoning" || (m.role === "assistant" && m.thinking === true);

// Memoized per message object: reducers replace only the touched message, so a repaint re-renders just that
// row's markdown. `live` marks the row the agent is still writing.
const MessageRow = memo(function MessageRow({ m, live }: { m: Message; live: boolean }) {
  if (isReasoning(m)) {
    const content = m.content?.trim();
    if (!content) return null;
    // Folded by default and left uncontrolled, so a row the user opened stays open while it streams.
    return (
      <details className="group mb-1.5">
        <summary
          className={`${STEP_ROW} w-fit cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden text-text-3 hover:text-text-2`}
        >
          <StepIcon>
            {live ? (
              <Spinner />
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden className="w-2.5 h-2.5 transition-transform group-open:rotate-90">
                <path
                  d="M6 3.5 10.5 8 6 12.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </StepIcon>
          {live ? "Thinking…" : "Reasoning"}
        </summary>
        {/* A rule under the icon column, the text indented to where the labels start. */}
        <div className="mt-1 ml-2 pl-[11px] border-l border-border text-[12px] leading-[1.5] text-text-3 [&_strong]:font-semibold">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
            {content}
          </ReactMarkdown>
        </div>
      </details>
    );
  }
  if (m.role === "tool_start") {
    return (
      <div className="flex flex-col gap-1.5 mb-1.5">
        {/* A finished call stays as legible as a running one: only the ✓ or ✗ in place of the spinner tells them apart. */}
        <div className={`${STEP_ROW} text-primary-2`}>
          <StepIcon>{!m.toolDone ? <Spinner /> : m.toolFailed ? <span className="text-danger">✗</span> : "✓"}</StepIcon>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <b>{m.toolLabel ?? m.toolName}</b>
            {/* The description is what the user reads, so it stands out from the label in the deep brand purple. */}
            {m.toolSummary && <span className="text-primary-ink"> {m.toolSummary}</span>}
          </span>
        </div>
        {/* Same 8-char id the callee's conversation switcher shows, so the link matches. */}
        {m.calleeConversationId && m.calleeWorkspaceId && (
          <a
            href={`/workspace/${m.calleeWorkspaceId}?conversation=${m.calleeConversationId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono text-[12px] leading-[1.4] text-primary-ink hover:underline pl-5 pr-0.5 self-start"
          >
            ↳ View conversation {m.calleeConversationId.slice(0, 8)}
            {m.calleeWorkspaceName ? ` with agent ${m.calleeWorkspaceName}` : ""} ↗
          </a>
        )}
      </div>
    );
  }
  if (m.role === "limit_notice") {
    return (
      <div className={`${STEP_ROW} text-text-3 py-1`}>
        <StepIcon>⚠</StepIcon>
        Iteration limit reached — response may be incomplete.
      </div>
    );
  }
  if (m.role === "disconnected") {
    return (
      <div className={`${STEP_ROW} text-text-3 py-1`}>
        <StepIcon>⌁</StepIcon>
        Connection interrupted — reconnecting. The agent is still working.
      </div>
    );
  }
  if (m.role === "error") {
    return <div className="px-0.5 py-1 text-[12.5px] text-danger">✗ {m.content}</div>;
  }
  if (m.role === "usage") {
    return (
      <TokenUsageLine
        inputTokensTotal={m.inputTokensTotal ?? 0}
        inputTokensCacheRead={m.inputTokensCacheRead ?? 0}
        outputTokensTotal={m.outputTokensTotal ?? 0}
        scope="for this agent loop"
      />
    );
  }
  if (m.role === "assistant") {
    const content = m.content ?? "";
    if (!content.trim()) return null;
    return (
      <div className="flex justify-start">
        <div className="bubble-agent md-prose">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
            {content}
          </ReactMarkdown>
        </div>
      </div>
    );
  }
  return (
    <div className="flex justify-end">
      <div className="max-w-[84%] px-3 py-2 rounded-xl rounded-br-sm text-sm leading-[1.45] break-words bg-primary text-white whitespace-pre-wrap">
        {m.content}
      </div>
    </div>
  );
});

const SendIcon = () => (
  <svg
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="12" y1="19" x2="12" y2="5" />
    <polyline points="5 12 12 5 19 12" />
  </svg>
);

/** The latest run the server announced on the workspace; `seq` grows by one per announcement. */
export type RunStarted = { conversationId: string; seq: number };

export default function ChatPanel({
  workspaceId,
  conversationId,
  initialConversation,
  conversationsLoading = false,
  conversationsError = false,
  onRetryConversations,
  onAgentTurnComplete,
  onRunStart,
  runStarted,
}: {
  workspaceId: string;
  conversationId: string | null;
  initialConversation?: InitialConversation | null;
  conversationsLoading?: boolean;
  conversationsError?: boolean;
  onRetryConversations?: () => void;
  onAgentTurnComplete?: () => void;
  onRunStart?: () => void;
  runStarted?: RunStarted | null;
}) {
  const [draft, setDraft] = useState("");
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const { candidates, refresh: refreshMentions } = useMentionCandidates(workspaceId);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // Whether the view is "stuck" to the bottom. While true, new content auto-scrolls into view; once
  // the user scrolls up to read, it goes false and streaming stops yanking them back down.
  const pinnedRef = useRef(true);
  // The id whose inline payload we've already consumed, so we use it once (first paint) and then
  // always re-fetch — the payload can go stale once the conversation is used.
  const consumedInitialRef = useRef<string | null>(null);

  const {
    messages,
    historyLoading,
    historyError,
    streaming,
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
  } = useAgentStream(workspaceId, conversationId, { onTurnComplete: onAgentTurnComplete });

  // A run started elsewhere in this conversation is followed live; this tab's own run is already streaming.
  // Seeded at mount, so an announcement made before this conversation was opened is not followed twice.
  const seenRunRef = useRef(runStarted?.seq);
  useEffect(() => {
    if (!runStarted || runStarted.seq === seenRunRef.current) return;
    seenRunRef.current = runStarted.seq;
    if (runStarted.conversationId === conversationId && !streaming) void followRun();
  }, [runStarted, conversationId, streaming, followRun]);

  useEffect(() => {
    if (!pinnedRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: streaming ? "instant" : "smooth" });
  }, [messages, streaming]);

  // Recompute stickiness on scroll: pinned when within ~80px of the bottom (covers smooth-scroll
  // overshoot and sub-pixel rounding). Updating a ref avoids a re-render per scroll event.
  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  // When a run begins, nudge the switcher to refresh so its "running" dot lights up immediately and
  // its (idle-stopped) polling restarts for the duration of the run.
  useEffect(() => {
    if (streaming) onRunStart?.();
  }, [streaming, onRunStart]);

  // Load the selected conversation: render its saved history, then re-attach to its in-flight run
  // (if any) to watch it continue live. Detaches the previous conversation's stream on switch.
  useEffect(() => {
    pinnedRef.current = true;
    if (!conversationId) {
      reset();
      return;
    }
    // Fast path: the inline payload that came with the conversation list, used once on first paint.
    if (initialConversation?.id === conversationId && consumedInitialRef.current !== conversationId) {
      consumedInitialRef.current = conversationId;
      hydrate(initialConversation.transcript);
      if (initialConversation.running) attachLive(initialConversation.userInput);
      return detach;
    }
    // Stale-response guarding lives inside the hook, keyed off the same detach() that runs here on
    // switch, so an in-flight load cannot paint into the wrong conversation.
    loadConversation();
    return detach;
  }, [workspaceId, conversationId, hydrate, attachLive, loadConversation, reset, detach, initialConversation]);

  useEffect(() => {
    if (!streaming) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") stop();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [streaming, stop]);

  const mentionItems = mention ? filterMentions(candidates, mention.query, 10) : [];
  const menuOpen = mention !== null && mentionItems.length > 0;

  function syncMention(value: string, caret: number) {
    const m = activeMention(value, caret);
    setMention(m);
    setActiveIndex(0);
    // Refetch only as the menu opens (closed -> open), so a fresh list appears each time you type "@"
    // without a request on every keystroke while narrowing the query.
    if (m && !mention) void refreshMentions();
  }

  function selectMention(node: TreeNode) {
    const ta = taRef.current;
    if (!mention || !ta) return;
    const caret = ta.selectionStart ?? draft.length;
    const { text, caret: next } = applyMention(draft, caret, mention.start, node.path, node.type === "directory");
    setDraft(text);
    setMention(null);
    requestAnimationFrame(() => {
      ta.focus();
      ta.selectionStart = ta.selectionEnd = next;
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
    });
  }

  const loadingMessages = conversationsLoading || historyLoading;
  const loadingError = conversationsError || historyError;
  // While the agent is reasoning, its folded row carries the spinner, in place of the typing dots.
  const lastLive = streaming && messages.length > 0 ? messages.length - 1 : -1;
  const reasoningLive = lastLive >= 0 && isReasoning(messages[lastLive]);

  function handleSubmit() {
    if (!draft.trim() || streaming || loadingMessages || loadingError || !conversationId) return;
    const msg = draft.trim();
    setDraft("");
    setMention(null);
    if (taRef.current) taRef.current.style.height = "auto";
    pinnedRef.current = true;
    sendMessage(msg);
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-auto p-[14px_16px] flex flex-col gap-2">
        <AsyncState
          loading={loadingMessages}
          error={loadingError}
          onRetry={conversationsError ? onRetryConversations : () => void loadConversation()}
          loadingLabel="Loading messages…"
          errorLabel="Couldn’t load the conversation."
        />
        {messages.map((m, i) => (
          <MessageRow key={i} m={m} live={i === lastLive} />
        ))}

        {/* The paced row has its own spinner, so a throttled turn looks alive instead of hung. */}
        {streaming &&
          pendingTools === 0 &&
          !reasoningLive &&
          (queued ? (
            <QueuedRow />
          ) : paced ? (
            <PacedRow {...paced} />
          ) : (
            <div className="flex justify-start">
              <div className="bubble-agent md-prose typing">
                <span />
                <span />
                <span />
              </div>
            </div>
          ))}

        <div ref={bottomRef} />
      </div>

      <div className="relative flex items-end gap-2 px-3.5 pb-4 pt-3 border-t border-border bg-bg flex-shrink-0">
        {menuOpen && (
          <MentionMenu
            items={mentionItems}
            activeIndex={activeIndex}
            onHover={setActiveIndex}
            onSelect={selectMention}
          />
        )}
        <textarea
          ref={taRef}
          className="textarea min-h-[38px] max-h-[120px] overflow-auto"
          rows={1}
          value={draft}
          placeholder={streaming ? "Agent is running…" : "Ask the agent…"}
          disabled={streaming || loadingMessages || loadingError}
          onInput={(e) => {
            const t = e.target as HTMLTextAreaElement;
            t.style.height = "auto";
            t.style.height = Math.min(t.scrollHeight, 120) + "px";
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            syncMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => {
            const t = e.target as HTMLTextAreaElement;
            syncMention(t.value, t.selectionStart ?? t.value.length);
          }}
          onBlur={() => setMention(null)}
          onKeyDown={(e) => {
            if (menuOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % mentionItems.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + mentionItems.length) % mentionItems.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                selectMention(mentionItems[activeIndex]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMention(null);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSubmit();
            }
          }}
        />
        {streaming ? (
          <button
            className="w-9 h-9 rounded-lg border-0 bg-danger-fill text-white inline-flex items-center justify-center cursor-pointer transition-[background,opacity] duration-[140ms] flex-none hover:opacity-90"
            onClick={() => stop()}
            title="Stop (Esc)"
          >
            <span className="w-3 h-3 bg-white rounded-[2px]" />
          </button>
        ) : (
          <button
            className="w-9 h-9 rounded-lg border-0 bg-primary text-white inline-flex items-center justify-center cursor-pointer transition-[background,opacity] duration-[140ms] flex-none hover:bg-primary-2 disabled:opacity-45 disabled:cursor-not-allowed"
            disabled={!draft.trim() || !conversationId || loadingMessages || loadingError}
            onClick={handleSubmit}
            title="Send (Enter)"
          >
            <SendIcon />
          </button>
        )}
      </div>
    </div>
  );
}
