// Builds the LangChain SystemMessage injected at the start of every agent conversation.
// Also exports buildStructuredResponderBlock, appended per skill call by executeSkill.

import { SystemMessage } from "@langchain/core/messages";
import { getProviderMetadata } from "./buildModel";
import type { LLMProviderConfig } from "./interfaces";
import { NEEDS_INPUT_KEY, type SkillDefinition } from "@/lib/skills/types";
import type { WorkspacePromptInputs } from "./promptContext";

export interface PromptConfig {
  supportsPromptCaching: boolean;
  anthropicCacheTtl1h: boolean;
}

export function buildPromptConfig(config: LLMProviderConfig): PromptConfig {
  return {
    supportsPromptCaching: getProviderMetadata(config.provider).supportsPromptCaching,
    anthropicCacheTtl1h: config.anthropicCacheTtl1h,
  };
}

// Only what is specific to PAODO: anything a capable coding agent would do anyway is left out on purpose.
function buildStaticInstructions(): string {
  return `You are the agent of a PAODO workspace: an Ubuntu container where you run as the non-root user \`dev\`. Your reply without a tool call ends the run and is all an API or agent caller receives: say what you produced and where.

- \`/workspace\` is your working directory, shared with the user, who sees its files and their history. Anything worth keeping goes there, service data included; \`/tmp\` is discarded.
- Everything you install persists across runs and container rebuilds, apt packages and your home included.
- Nothing here serves browser previews: a web app must be deployed elsewhere to be used.
- \`.skills/*.json\` is this workspace's public contract: connected agents and MCP clients can call each skill. The format is in \`.skills/example-skill.json.template\`.
`;
}
// Per-call skill schema, appended to userInput rather than the system prompt so direct chats stay free-form.
export function buildStructuredResponderBlock(skill: SkillDefinition): string {
  return `# Structured skill response
You are handling the skill call "${skill.id}" using the arguments above.
Return exactly one JSON object matching this output schema, without prose or markdown fences:
${JSON.stringify(skill.output, null, 2)}
Required fields must be present, and included values must match their declared schemas. Extra fields are allowed.
If the call cannot be completed because input is missing or needs correction, return exactly {"${NEEDS_INPUT_KEY}": "<one specific question or correction>"}.`;
}

// Pure: callers pass the whole WorkspacePromptInputs bag so no piece can be dropped. Takes the display name
// explicitly, since the directory is an opaque id.
export function buildSystemPrompt(
  workspaceName: string,
  promptConfig: PromptConfig,
  inputs: WorkspacePromptInputs = {},
): SystemMessage {
  const { agentsContent, drivesInfo, mcpServersInfo, secretsInfo, backgroundTasksInfo, networkInfo } = inputs;
  const date = new Date().toDateString();

  const agentsSection = agentsContent?.trim() ?? "";
  const agentsBlock = agentsSection ? `# /workspace/AGENTS.md\n${agentsSection}\n\n` : "";

  // Network status leads: whether the network and apt_install exist should shape every other decision.
  const dynamicContext = `${networkInfo ? networkInfo + "\n\n" : ""}${drivesInfo ? drivesInfo + "\n\n" : ""}${mcpServersInfo ? mcpServersInfo + "\n\n" : ""}${secretsInfo ? secretsInfo + "\n\n" : ""}${backgroundTasksInfo ? backgroundTasksInfo + "\n\n" : ""}${agentsBlock}Workspace: ${workspaceName} · Today: ${date}`;

  return new SystemMessage({
    content: [
      {
        type: "text",
        text: buildStaticInstructions(),
      },
      {
        type: "text",
        text: dynamicContext,
        // cache_control on the LAST block caches the whole system message (static block alone is under 1024 tokens).
        // ANTHROPIC_CACHE_TTL_1H=true extends the TTL to 1h (needs the prompt-caching-scope-2026-01-05 beta).
        ...(promptConfig.supportsPromptCaching
          ? {
              cache_control: {
                type: "ephemeral",
                ...(promptConfig.anthropicCacheTtl1h ? { ttl: "1h" } : {}),
              },
            }
          : {}),
      },
    ],
  });
}
