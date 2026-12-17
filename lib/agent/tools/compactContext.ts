// A signal tool: the runner compacts `messages` after the turn commits, keeping tool_call/result pairs intact.
// For light/medium, the ack's `next_step` survives as the last ToolMessage.

import { StructuredTool } from "@langchain/core/tools";
import { z } from "zod";

const schema = z.object({
  level: z
    .enum(["light", "medium", "hard"])
    .describe(
      "light: drop old tool output, keeping all reasoning. medium: summarize all but the last few turns. " +
        "hard: replace everything with one summary.",
    ),
  next_step: z.string().describe("The next concrete task; it survives any level."),
});

export class CompactContextTool extends StructuredTool<typeof schema> {
  name = "compact_context";
  description = "Shrink this conversation to free context on a long job, then continue with next_step.";
  schema = schema;

  protected async _call({ level, next_step }: z.infer<typeof schema>): Promise<string> {
    // No surgery here (no access to messages). The runner reads this tool call and compacts.
    return `[Context compacted: ${level}.] Next step: ${next_step}`;
  }
}
