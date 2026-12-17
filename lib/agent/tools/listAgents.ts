// external_agent's list: the workspaces this one can call, with their live skills; ones without skills are
// listed as not callable.

import { getCallees } from "@/lib/agent/graph";
import { loadSkills } from "@/lib/skills/store";
import type { IWorkspaceReader } from "../../infra/interfaces";
import type { SkillDefinition, SkillSchema } from "@/lib/skills/types";

// "check-stock(sku: string, format?: string)" — `?` marks params not in the required array.
function formatInput(input: SkillSchema): string {
  const props = input.properties ?? {};
  const required = new Set(input.required ?? []);
  return Object.entries(props)
    .map(([name, p]) => `${name}${required.has(name) ? "" : "?"}: ${p.type ?? "any"}`)
    .join(", ");
}

// "{ in_stock: boolean, quantity: number }"
function formatOutput(output: SkillSchema): string {
  const props = output.properties ?? {};
  const fields = Object.entries(props).map(([name, p]) => `${name}: ${p.type ?? "any"}`);
  return fields.length ? `{ ${fields.join(", ")} }` : "{}";
}

function formatExample(schema: SkillSchema): string | null {
  if (!Array.isArray(schema.examples) || !schema.examples.length) return null;
  return JSON.stringify(schema.examples[0]);
}

export function formatSkill(skill: SkillDefinition): string {
  const desc = skill.description ? ` — ${skill.description}` : "";
  const inputExample = formatExample(skill.input);
  const outputExample = formatExample(skill.output);
  return [
    `  → ${skill.id}(${formatInput(skill.input)})${desc}`,
    `    returns: ${formatOutput(skill.output)}`,
    ...(inputExample ? [`    example input: ${inputExample}`] : []),
    ...(outputExample ? [`    example output: ${outputExample}`] : []),
  ].join("\n");
}

export async function listConnectedAgents(
  callerWorkspaceId: string,
  store: IWorkspaceReader,
  loadSkillsFn: typeof loadSkills = loadSkills,
): Promise<string> {
  const calleeIds = getCallees(callerWorkspaceId);
  if (!calleeIds.length) return "No agents connected to this workspace.";

  const sections = await Promise.all(
    calleeIds.map(async (id) => {
      const ws = store.getWorkspace(id);
      if (!ws) return `- ${id}`;
      const skills = await loadSkillsFn(ws.dir);
      if (!skills.length) return `- ${ws.name}\n  (no skills declared — not callable)`;
      return `- ${ws.name}\n${skills.map(formatSkill).join("\n")}`;
    }),
  );

  return `Connected agents:\n\n${sections.join("\n\n")}`;
}
