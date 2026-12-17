// The rendered message shape, produced both by the server (stored history) and the client (live events), so
// it belongs to neither. Dependency-free.

export interface Message {
  role: "user" | "assistant" | "tool_start" | "error" | "limit_notice" | "reasoning" | "usage" | "disconnected";
  content?: string;
  toolName?: string;
  // The provider's tool_call id, when it supplied one. Identifies which bubble a later
  // tool_link/tool_result belongs to when one turn opens several bubbles for the same tool.
  toolCallId?: string;
  // Set with toolSummary from the call's arguments, since some labels depend on them (drive_terminal's mode).
  toolLabel?: string;
  toolSummary?: string;
  toolTooltip?: string;
  toolDone?: boolean;
  /** Set when the call's result is an error, by the same rule the usage dashboard applies. */
  toolFailed?: boolean;
  // A call's full arguments and output, only when asked for (`toolDetail`): the web chat shows neither.
  toolInput?: Record<string, unknown>;
  toolOutput?: string;
  // Set only on a completed external_agent call bubble: deep-link to the callee's persisted session.
  calleeWorkspaceId?: string;
  calleeWorkspaceName?: string;
  calleeConversationId?: string;
  thinking?: boolean;
  inputTokensTotal?: number;
  inputTokensCacheRead?: number;
  outputTokensTotal?: number;
}
