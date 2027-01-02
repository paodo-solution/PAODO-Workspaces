// Everything a programmatic caller would otherwise restate: settable fields, channels, limits, vocabularies
// and what replies mean — each built from the constant or type its own code enforces, so no copy can age.
import {
  MAX_DRIVE_LISTING_ENTRIES,
  MCP_SERVER_MEMORY,
  MCP_TOOL_MAX_RESULT_BYTES,
  MCP_TOOL_TIMEOUT_MS,
} from "@/lib/infra/limits";
import { CREDENTIAL_CHANNELS, PLATFORM_CONTRACT_VERSION } from "@/lib/infra/security/platformAccessPolicy";
import { SESSION_PREVIEW_MAX_CHARS } from "@/lib/operations/conversations/sessions";
import { scheduleTickMs } from "@/lib/schedules/tick";
import type { RunStatus } from "@/lib/schedules/types";
import { MAX_DASHBOARD_TURNS, type SessionOrigin, type SessionStatus, type ToolStatus } from "@/lib/usage/types";
import { MAX_DRIVE_NAME_LENGTH } from "@/lib/drives/name";
import { MAX_DRIVE_DESCRIPTION_LENGTH } from "@/lib/drives/limits";
import { MAX_INSTRUCTIONS_LENGTH, MAX_TITLE_LENGTH, RUN_FILE, SERVER_FILE, TOOLS_FILE } from "@/lib/mcpServers/layout";
import { MAX_MCP_SERVER_NAME_LENGTH } from "@/lib/mcpServers/name";
import { EXAMPLE_FILES } from "@/lib/mcpServers/requirements";
import { UPDATABLE_FIELDS as DRIVE_UPDATABLE_FIELDS } from "@/lib/operations/drives/manage";
import { UPDATABLE_FIELDS as MCP_SERVER_UPDATABLE_FIELDS } from "@/lib/operations/mcpServers/manage";
import { SCHEDULE_FIELDS } from "@/lib/operations/schedules/schedule";
import { WORKSPACE_UPDATABLE_FIELDS } from "@/lib/operations/workspace/update";
import { MAX_ALLOWED_DOMAINS } from "@/lib/operations/egressSettings";
import { INTERVAL_UNITS, MAX_INTERVAL_VALUE, MAX_PROMPT_LENGTH, MIN_INTERVAL_VALUE } from "@/lib/schedules/types";
import {
  MAX_MAX_ITERATIONS,
  MAX_MAX_RUN_MINUTES,
  MAX_WORKSPACE_DESCRIPTION_LENGTH,
  MIN_MAX_ITERATIONS,
  MIN_MAX_RUN_MINUTES,
} from "@/lib/workspace/limits";
import { MAX_WORKSPACE_NAME_LENGTH } from "@/lib/workspace/name";

// `type` is the JSON type, `values` any closed set, `rule` the accepted format as a phrase, `effect` what the
// setting does in sentences, where its name alone would not say. Descriptive only: never contradicts a validator.
export interface ContractField {
  type: "string" | "int" | "boolean" | "string[]";
  values?: readonly string[];
  rule?: string;
  effect?: string;
}

/** Keyed by a route's own field list, so a field added there fails to compile until it is described here. */
type FieldsOf<Names extends readonly string[]> = Record<Names[number], ContractField>;

const MODEL_CATALOG = "from the model catalog (GET /api/models)";

/** Workspaces, drives and MCP servers share one name policy (name.ts in lib/workspace, lib/drives, lib/mcpServers). */
const NAME_RULE = (max: number) =>
  `1-${max} characters, no path separators, none of < > : " | ? *, no leading or trailing dot, not a Windows device name (CON, NUL, COM1…)`;

/** Uniqueness as normalizeForUniqueness enforces it: trimmed, NFC and case-folded, accents kept. */
const uniqueName = (noun: string, article = "a") =>
  `Unique across ${noun}s, ignoring case: an agent addresses ${article} ${noun} by name, so a taken name is refused.`;

/** A session status named in an effect, typed so a renamed status fails to compile here. */
const endsAs = (status: SessionStatus) => `the session ends ${status}`;

/** An inbound channel's toggle; its key is minted, rotated and revoked only by the key routes. */
const channelEffect = (channel: string) =>
  `While true, the ${channel} channel answers calls made with its key. Switching it keeps the key and never mints one.`;

const workspace: FieldsOf<typeof WORKSPACE_UPDATABLE_FIELDS> = {
  name: { type: "string", rule: NAME_RULE(MAX_WORKSPACE_NAME_LENGTH), effect: uniqueName("workspace") },
  description: {
    type: "string",
    rule: `0-${MAX_WORKSPACE_DESCRIPTION_LENGTH} characters`,
    effect: "Given to MCP clients as the workspace's instructions when they connect; empty means none.",
  },
  llmProvider: { type: "string", rule: `a provider ${MODEL_CATALOG}` },
  llmModel: { type: "string", rule: `one of the provider's models ${MODEL_CATALOG}` },
  reasoningEffort: { type: "string", rule: `a level the model accepts ${MODEL_CATALOG}` },
  maxIterations: {
    type: "int",
    rule: `${MIN_MAX_ITERATIONS}-${MAX_MAX_ITERATIONS} model turns per session`,
    effect: `At the limit the agent sums up without tools and ${endsAs("limit_reached")}.`,
  },
  maxRunMinutes: {
    type: "int",
    rule: `${MIN_MAX_RUN_MINUTES}-${MAX_MAX_RUN_MINUTES} minutes per session`,
    effect: `Past it the run is stopped and ${endsAs("timeout")}.`,
  },
  internetAccess: {
    type: "boolean",
    effect:
      "While false, the container reaches no host. While true, it reaches every host unless domainRestriction is true.",
  },
  domainRestriction: {
    type: "boolean",
    effect:
      "While true and internetAccess is true, the container reaches only allowedDomains; an empty list blocks every host.",
  },
  allowedDomains: {
    type: "string[]",
    rule: `at most ${MAX_ALLOWED_DOMAINS} public hostnames like api.vercel.com, no wildcard or IP; a scheme, path or port is dropped`,
    effect:
      "Replaces the whole list; an empty one clears it. Each entry matches one host exactly and case-insensitively: " +
      "vercel.com does not cover api.vercel.com. Kept while domainRestriction or internetAccess is false, and " +
      "enforced once both are true.",
  },
  workspaceApiAccess: { type: "boolean", effect: channelEffect("agent API") },
  workspaceMcpAccess: { type: "boolean", effect: channelEffect("MCP") },
};

const LOCAL_CLOCK = "YYYY-MM-DDTHH:mm on the timezone's clock, no seconds, Z or offset";

const schedule: FieldsOf<typeof SCHEDULE_FIELDS> = {
  prompt: {
    type: "string",
    rule: `at most ${MAX_PROMPT_LENGTH.toLocaleString("en-US")} characters`,
    effect: "The message each run sends; required while enabled.",
  },
  intervalValue: { type: "int", rule: `${MIN_INTERVAL_VALUE}-${MAX_INTERVAL_VALUE}` },
  intervalUnit: { type: "string", values: INTERVAL_UNITS },
  startAt: { type: "string", rule: `${LOCAL_CLOCK}, e.g. 2026-10-02T09:00` },
  endAt: {
    type: "string",
    rule: "optional, startAt's format and after it, e.g. 2026-10-31T18:00",
    effect: "No run starts at or after it; without one an enabled job runs until disabled. Empty clears it.",
  },
  timezone: { type: "string", rule: "standard timezone name, e.g. Europe/Paris" },
  enabled: { type: "boolean", effect: "While false, no run fires; every other setting is kept." },
};

const drive: FieldsOf<typeof DRIVE_UPDATABLE_FIELDS> = {
  name: { type: "string", rule: NAME_RULE(MAX_DRIVE_NAME_LENGTH), effect: uniqueName("drive") },
  description: {
    type: "string",
    rule: `0-${MAX_DRIVE_DESCRIPTION_LENGTH} characters`,
    effect:
      "Shown beside the drive's name to every agent connected to it, so say what belongs in it; empty means none.",
  },
  writable: {
    type: "boolean",
    effect:
      "Whether connected agents may change the drive's files; false, the default, keeps it read-only for agents. The UI, API and CLI can always write.",
  },
};

// Internet access reads as a workspace's does, but holds for the server's own code only.
const mcpServer: FieldsOf<typeof MCP_SERVER_UPDATABLE_FIELDS> = {
  name: {
    type: "string",
    rule: NAME_RULE(MAX_MCP_SERVER_NAME_LENGTH),
    effect: uniqueName("MCP server", "an"),
  },
  instructions: {
    type: "string",
    rule: `0-${MAX_INSTRUCTIONS_LENGTH} characters`,
    effect:
      `Given to every agent connected to the server: when and how to use its tools. Written to ${SERVER_FILE}, and ` +
      "required once the server has tools.",
  },
  internetAccess: {
    type: "boolean",
    effect:
      "While false, the default, the server's tools reach no host. While true, they reach every host unless " +
      "domainRestriction is true. The workspaces that use them are not affected.",
  },
  domainRestriction: {
    type: "boolean",
    effect:
      "While true and internetAccess is true, the tools reach only allowedDomains; an empty list blocks every host.",
  },
  allowedDomains: workspace.allowedDomains,
};

/** Hard numbers a caller would otherwise quote from memory. Each is the constant its code enforces. */
function limits() {
  return {
    listingEntries: MAX_DRIVE_LISTING_ENTRIES,
    sessionPreviewChars: SESSION_PREVIEW_MAX_CHARS,
    sessionListModelCalls: MAX_DASHBOARD_TURNS,
    scheduleTickSeconds: Math.round(scheduleTickMs() / 1000),
  };
}

/** Closed vocabularies, each value with what it means. Keyed by the type, so a new value must be given one. */
const sessionStatus: Record<SessionStatus, string> = {
  running: "still going",
  success: "ended well",
  failed: "ended on an error",
  cancelled: "was cancelled",
  timeout: "ran out of time",
  limit_reached: "reached its iteration limit",
  incomplete: "did not finish",
};

const sessionOrigin: Record<SessionOrigin, string> = {
  chat: "the workspace chat",
  api: "the agent API",
  mcp: "MCP",
  scheduled: "the workspace's scheduled job",
  agent: "another workspace's agent, through the graph",
  manual: "older chat sessions",
};

const toolStatus: Record<ToolStatus, string> = {
  ok: "the tool returned",
  error: "the tool failed",
  needs_input: "a call to another workspace's agent is waiting on a retry",
};

const scheduleRunStatus: Record<RunStatus, string> = { ok: "the run succeeded", error: "the run failed" };

/** `a (what a means), b (what b means)` — a vocabulary spelled out where a sentence needs it whole. */
const explained = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([value, meaning]) => `${value} (${meaning})`)
    .join(", ");

// What the replies and behaviours a caller meets mean, in sentences owned beside the code that makes
// them true. They name fields and rules, never a client's commands: more than one client reads this.
function describe() {
  const { sessionPreviewChars, sessionListModelCalls, scheduleTickSeconds } = limits();
  return {
    key: {
      workspaceApiKey: "The agent API secret, readable exactly once — when it is generated or rotated.",
      workspaceMcpKey: "The MCP secret, readable exactly once — when it is generated or rotated.",
      workspaceApiAccess: "Whether the agent API channel is open.",
      workspaceApiHasKey: "Whether an agent API key is present.",
      workspaceMcpAccess: "Whether the MCP channel is open.",
      workspaceMcpHasKey: "Whether an MCP key is present.",
      internetAccess: "The workspace's egress setting — reported here, but gates neither channel.",
      usable: "A key is usable only when its channel's access and hasKey are both true.",
    },
    schedule: {
      lastRun:
        `The last run, absent until the job has run once: at, when it ended; status, ${Object.keys(scheduleRunStatus).join(" or ")}; ` +
        "conversationId, the conversation it ran in, absent if it failed before starting; error, why it " +
        "failed, absent when ok.",
      times:
        "Every time is on timezone's clock: startAt and endAt as set, no seconds, Z or offset; nextRunAt, " +
        "createdAt and lastRun.at with their offset, e.g. 2026-10-03T09:00+02:00. endAt is null when the job " +
        "has no end.",
      timing:
        "The job fires every intervalValue intervalUnit from startAt, read on timezone's clock; the first run " +
        "is the first of those after now, and none fire at or after endAt. Due runs are looked for every " +
        `${scheduleTickSeconds} seconds; downtime and overlapping scheduled occurrences are skipped.`,
    },
    conversation: {
      id: "The conversation's own id.",
      title: "The id's first 8 characters unless one was given; never rewritten.",
      lastMessageAt: "When the conversation last saved a message, which is the order of the list.",
      running: "Whether a session is in progress in it right now.",
    },
    sessionSummary: {
      sessionId: "The session's own id.",
      startedAt: "When the session's first model call was recorded.",
      status: `One of ${explained(sessionStatus)}.`,
      userInput: `The first ${sessionPreviewChars} characters of the user's message; absent when the session recorded none.`,
      agentResponse:
        `The first ${sessionPreviewChars} characters of the agent's final answer, its last reply that called no ` +
        "tool; absent when there is none (failed, stopped or still running).",
      userInputChars: "Characters in the whole user message.",
      agentResponseChars: "Characters in the whole final answer.",
      "not listed":
        "Tokens, cost, models and the number of tool calls, which one session read alone gives. Also a session " +
        "that failed before its first model call, and the oldest sessions of a conversation past " +
        `${sessionListModelCalls.toLocaleString("en-US")} model calls.`,
    },
    session: {
      error: "Why the session stopped, when it recorded a reason; absent when it recorded none.",
      origin: `What started it: ${explained(sessionOrigin)}.`,
      models: "Every model the session used, first-seen order.",
      inputTokensUncached: "Input tokens not served from the provider's cache.",
      inputTokensCacheRead: "Input tokens read from the provider's cache.",
      outputTokensTotal: "Output tokens.",
      callCount: "How many tool calls the session made, failed ones included.",
      costByCurrency: "Cost in EUR or USD.",
      userInput: "The user's message, uncut; absent when the session recorded none.",
      agentResponse:
        "The agent's final answer, its last reply that called no tool, uncut; absent when there is none " +
        "(failed, stopped or still running).",
    },
    callSummary: {
      callId: "The call's own id.",
      timestamp:
        "When its model call was recorded, once the tools that call requested had returned; calls " +
        "requested together share one.",
      tool: "Which tool ran.",
      status: `One of ${explained(toolStatus)}.`,
      inputChars: "Characters in the call's arguments, counted as JSON text.",
      outputChars: "Characters in what the tool returned.",
      running:
        "A session still in progress lists the calls recorded so far; a call appears once every call " +
        "requested with it has returned.",
    },
    call: {
      input: "The arguments the agent gave the tool, one field each, uncut.",
      output: "What the tool returned to the agent, uncut.",
    },
    // Kept for CLIs that still print it; fields.drive.name now says the same. Drop with the next version.
    drive: { unique: uniqueName("drive") },
    mcpServer: {
      [SERVER_FILE]: "instructions: when and how agents should use the server.",
      [TOOLS_FILE]:
        "tools: the list of tools in the standard MCP format. Each needs a name, a title of at most " +
        `${MAX_TITLE_LENGTH} characters, a description, an inputSchema and an outputSchema, where every value has a type.`,
      [RUN_FILE]:
        "Exports tools, an object with one function per tool, under the same name. It gets the arguments as one " +
        "object and returns plain data matching outputSchema; what it throws is what the agent reads. Run by Node, it " +
        "can start scripts in other languages. No package is installed: standard libraries only.",
      // Kept for CLIs that still print it; run.ts now says the same. Drop with the next version.
      code: "Run by Node, it can start scripts in other languages. No package is installed: standard libraries only.",
      checks:
        "A push is checked whole, with the files already there, and run.ts is loaded. Anything missing refuses it, " +
        "lists every problem and saves nothing. A server's folder is refused anywhere but at the root. A deletion " +
        "that would leave the server incomplete is refused too.",
      secrets:
        "Added by the user in the PAODO UI, never written in the code. In run.ts, send a secret named API_KEY as " +
        "process.env.API_KEY, unchanged, over HTTPS, to its domains only. Needs internetAccess on.",
      limits:
        `${MCP_TOOL_TIMEOUT_MS / 1000} seconds per call, ${MCP_SERVER_MEMORY.toUpperCase()}B of memory and ` +
        `${MCP_TOOL_MAX_RESULT_BYTES / (1024 * 1024)} MB per answer. The server's own folder is read-only, and nothing ` +
        "written elsewhere is kept.",
    },
    connection: {
      pairs:
        "A drive and a workspace: a drive link. An MCP server and a workspace: an MCP server link. Both in either " +
        "order. Two workspaces: an agent call, the first calling the second. Any other pair is refused, and so is " +
        "the same id twice.",
      agentCalls:
        "One way only, and a capability: the caller is given the delegation tools and may run the " +
        "callee, which is not true the other way round. The graph stays acyclic, so an edge that would " +
        "let a workspace be reached from its own callee is refused — connect the pair the other way.",
      driveLinks:
        "Both ends read and write the same files, and the workspace can address the drive by name from " +
        "that moment. Every workspace already on the drive sees whatever this one writes.",
      mcpLinks:
        "The workspace's agent can call every tool of the MCP server from its next message. It never sees the " +
        "server's code or secrets, and lends it none of its own.",
      idempotent:
        "Connecting an already-connected pair is not an error and not a second connection: it answers with " +
        "the id the pair already has.",
      connectionId:
        "The id itself says which graph it is in — link_ for a drive link, call_ for an agent call, " +
        "mcp_ for an MCP server link. The id of a workspace, drive or MCP server is not one and is refused.",
    },
  };
}

export interface PlatformContract {
  version: number;
  fields: {
    workspace: typeof workspace;
    schedule: typeof schedule;
    drive: typeof drive;
    mcpServer: typeof mcpServer;
  };
  channels: typeof CREDENTIAL_CHANNELS;
  limits: ReturnType<typeof limits>;
  values: Record<"sessionStatus" | "sessionOrigin" | "toolStatus" | "scheduleRunStatus", Record<string, string>>;
  describe: ReturnType<typeof describe>;
  /** Whole files a caller can start from, by name. */
  examples: { mcpServer: typeof EXAMPLE_FILES };
}

export function getPlatformContract(): PlatformContract {
  return {
    version: PLATFORM_CONTRACT_VERSION,
    fields: { workspace, schedule, drive, mcpServer },
    channels: CREDENTIAL_CHANNELS,
    limits: limits(),
    values: { sessionStatus, sessionOrigin, toolStatus, scheduleRunStatus },
    describe: describe(),
    examples: { mcpServer: EXAMPLE_FILES },
  };
}
