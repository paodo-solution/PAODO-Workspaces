// external_agent: lists the workspaces this one has an Agent Graph edge to, or calls one of their skills with
// typed args (executeSkill enforces the contract). Named call_agent and list_agents in older conversations.

import { StructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import type { IWorkspaceLookup, IContainerManager } from "../../infra/interfaces";
import type { SkillConfig } from "../interfaces";
import { executeSkill } from "../skills/executeSkill";
import { isTerminalProviderCode } from "../providerFailure";
import { createLogger } from "../../infra/logger";
import { toolError } from "../toolUtils";
import { listConnectedAgents } from "./listAgents";
import { loadSkills } from "@/lib/skills/store";

// Shorter than the general tool result cap — skill outputs are structured data, not raw
// output, so 8k is enough and keeps nested agent-call chains from ballooning the context.
const MAX_RESPONSE_CHARS = 8_000;

const schema = z.object({
  action: z.enum(["list", "call"]).describe("list or call."),
  workspace: z.string().optional().describe("Workspace name, for call."),
  skill: z.string().optional().describe("Skill id, for call."),
  args: z.record(z.string(), z.unknown()).optional().describe("Input matching the skill's schema, for call."),
});

type Input = z.infer<typeof schema>;
type CallInput = { workspace: string; skill: string; args: Record<string, unknown> };

/** Deep-link target for the callee's persisted session — the callee's workspace + conversation. */
export interface ExternalAgentMeta {
  conversationId: string;
  workspaceId: string;
  workspaceName: string;
}

/** What runCall/callWithMeta return: the model-facing string plus optional UI link metadata. */
export interface ExternalAgentResult {
  result: string;
  meta?: ExternalAgentMeta;
}

export class ExternalAgentTool extends StructuredTool<typeof schema> {
  name = "external_agent";
  description =
    "Workspaces connected to this one. list: their skills, with their inputs and outputs. call: run a skill and get " +
    "its JSON answer; the callee starts fresh, without this conversation.";
  schema = schema;

  private readonly log = createLogger("agentCall");
  // Consecutive input-validation failures per (callee, skill) within this session, so a
  // confused caller cannot hammer the same bad call indefinitely. Reset on any other outcome.
  private readonly inputFailures = new Map<string, number>();
  // Consecutive NEEDS_INPUT answers per (callee, skill) — tracked separately from
  // inputFailures because the caller's args were schema-valid; this is guidance, not blame.
  private readonly needsInputRounds = new Map<string, number>();

  constructor(
    private readonly callerWorkspaceId: string,
    private readonly store: IWorkspaceLookup,
    private readonly containers: IContainerManager,
    private readonly skillConfig: SkillConfig,
    private readonly loadSkillsFn: typeof loadSkills = loadSkills,
  ) {
    super();
  }

  protected async _call(input: Input): Promise<string> {
    return (await this.run(input)).result;
  }

  // The runner's entry point. A call also returns the callee's conversation id for the UI deep-link, and
  // `onLink` fires as soon as that conversation exists. The runner passes raw args, so they are checked here.
  readonly callWithMeta = (
    input: Record<string, unknown>,
    onLink?: (meta: ExternalAgentMeta) => void,
    callerSignal?: AbortSignal,
  ): Promise<ExternalAgentResult> => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      return Promise.resolve({ result: `Error: invalid input: ${issues}` });
    }
    return this.run(parsed.data, onLink, callerSignal);
  };

  private async run(
    input: Input,
    onLink?: (meta: ExternalAgentMeta) => void,
    callerSignal?: AbortSignal,
  ): Promise<ExternalAgentResult> {
    if (input.action === "list") {
      return { result: await listConnectedAgents(this.callerWorkspaceId, this.store, this.loadSkillsFn) };
    }
    const { workspace, skill, args = {} } = input;
    if (!workspace || !skill) return { result: "Error: call needs workspace and skill; list shows them." };
    return this.runCall({ workspace, skill, args }, onLink, callerSignal);
  }

  private handleFailedResult(
    code: string,
    message: string,
    meta: ExternalAgentMeta | undefined,
    workspace: string,
    retryKey: string,
    maxInputRetries: number,
  ): ExternalAgentResult {
    if (code === "INPUT_VALIDATION_ERROR") {
      const failures = (this.inputFailures.get(retryKey) ?? 0) + 1;
      this.inputFailures.set(retryKey, failures);
      const terminal =
        failures >= maxInputRetries
          ? " Do NOT retry with the same args — re-read the skill's input with external_agent list."
          : "";
      return { result: `Error (${code}): ${message}${terminal}`, meta };
    }
    if (code === "NEEDS_INPUT") {
      this.inputFailures.delete(retryKey);
      const maxRounds = this.skillConfig.skillNeedsInputMaxRounds;
      const rounds = (this.needsInputRounds.get(retryKey) ?? 0) + 1;
      this.needsInputRounds.set(retryKey, rounds);
      if (rounds >= maxRounds) {
        return {
          result:
            `Error (NEEDS_INPUT): the target agent still needs different input: "${message}" ` +
            `That was round ${rounds} of ${maxRounds} — stop re-calling this skill and report what you learned instead.`,
          meta,
        };
      }
      return {
        result: `Needs input: the target agent needs different input: "${message}" Re-call the same skill with corrected args.`,
        meta,
      };
    }
    this.inputFailures.delete(retryKey);
    this.needsInputRounds.delete(retryKey);
    if (code === "NOT_CONNECTED") {
      return {
        result:
          `Permission denied: this workspace is not connected to "${workspace}" in the Agent Graph. ` +
          `Add an edge in the /graph page first.`,
        meta,
      };
    }
    if (isTerminalProviderCode(code)) {
      // Scoped to the callee, which may use another provider; no retry clears any of these.
      return {
        result:
          `Error (${code}): ${message} Do not re-call "${workspace}" — no retry can succeed until an ` +
          `operator fixes its model provider configuration. Report this to the user.`,
        meta,
      };
    }
    if (code === "CAPACITY_REACHED") {
      return {
        result: `Error (CAPACITY_REACHED): ${message} Do not retry immediately; continue other work or inform the user.`,
        meta,
      };
    }
    return { result: `Error (${code}): ${message}`, meta };
  }

  private cancelledResult(workspace: string, skill: string, meta?: ExternalAgentMeta): ExternalAgentResult {
    this.log.info(
      { callerWorkspaceId: this.callerWorkspaceId, callee: workspace, skill },
      "external_agent cancelled by caller",
    );
    return { result: `Error (CANCELLED): call to "${workspace}" was cancelled.`, meta };
  }

  private async runCall(
    { workspace, skill, args }: CallInput,
    onLink?: (meta: ExternalAgentMeta) => void,
    callerSignal?: AbortSignal,
  ): Promise<ExternalAgentResult> {
    const callee = this.store.getWorkspaceByName(workspace);
    if (!callee) {
      this.log.warn(
        { callerWorkspaceId: this.callerWorkspaceId, callee: workspace },
        "external_agent target not found",
      );
      return { result: `Error: workspace "${workspace}" not found.` };
    }

    const retryKey = `${callee.id}:${skill}`;
    const maxInputRetries = this.skillConfig.skillInputMaxRetries;
    if ((this.inputFailures.get(retryKey) ?? 0) >= maxInputRetries) {
      return {
        result:
          `Error: ${maxInputRetries} consecutive invalid calls to skill "${skill}" on "${workspace}". ` +
          `Stop retrying this skill — re-read its input with external_agent list and reconsider your approach.`,
      };
    }

    this.log.debug({ callerWorkspaceId: this.callerWorkspaceId, callee: workspace, skill }, "external_agent start");

    try {
      const result = await executeSkill(callee.id, this.callerWorkspaceId, skill, args, {
        signal: callerSignal,
        store: this.store,
        containers: this.containers,
        // callee.id is the link's workspace; pair it with the conversation id the instant it exists.
        onConversationStart: onLink
          ? (conversationId) => onLink({ conversationId, workspaceId: callee.id, workspaceName: callee.name })
          : undefined,
      });
      // The callee's persisted session, present whenever it actually ran. Surfaced as link
      // metadata regardless of success/failure — failed sessions are worth inspecting too.
      const meta = result.conversationId
        ? { conversationId: result.conversationId, workspaceId: callee.id, workspaceName: callee.name }
        : undefined;

      // The runner converts aborts into error events rather than throwing, so an abort
      // comes back as a failed result — detect it via the signal, not the error name.
      if (callerSignal?.aborted) {
        this.inputFailures.delete(retryKey);
        this.needsInputRounds.delete(retryKey);
        return this.cancelledResult(workspace, skill, meta);
      }

      if (result.state === "failed") {
        this.log.warn(
          {
            callerWorkspaceId: this.callerWorkspaceId,
            callee: workspace,
            skill,
            code: result.code,
            agentError: result.message,
          },
          "external_agent failed",
        );
        return this.handleFailedResult(result.code, result.message, meta, workspace, retryKey, maxInputRetries);
      }

      this.inputFailures.delete(retryKey);
      this.needsInputRounds.delete(retryKey);
      const output = JSON.stringify(result.output, null, 2);
      this.log.debug(
        { callerWorkspaceId: this.callerWorkspaceId, callee: workspace, skill, responseChars: output.length },
        "external_agent done",
      );
      const truncated =
        output.length > MAX_RESPONSE_CHARS
          ? output.slice(0, MAX_RESPONSE_CHARS) +
            `\n\n[response truncated — ${output.length} chars total, showing first ${MAX_RESPONSE_CHARS}]`
          : output;
      return { result: truncated, meta };
    } catch (err) {
      if (callerSignal?.aborted) {
        return this.cancelledResult(workspace, skill);
      }
      this.log.error(
        {
          event: "external_agent_unexpected_failure",
          outcome: "tool_error_returned",
          err,
          callerWorkspaceId: this.callerWorkspaceId,
          callee: workspace,
          skill,
        },
        "external_agent failed",
      );
      return { result: toolError(err) };
    }
  }
}
