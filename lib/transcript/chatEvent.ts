// What the web chat stream sends: the runner's events, each tool call with the label and summary the server wrote,
// since only it can name drives. Dependency-free, so the browser's reducers share the type.
import type { AgentEvent } from "@/lib/agent/runner";
import { classifyToolStatus } from "@/lib/agent/toolUtils";
import { describeToolCall, type DriveNamer, type ToolDisplay } from "./toolDisplay";

type ToolStartEvent = Extract<AgentEvent, { type: "tool_start" }>;
type ToolResultEvent = Extract<AgentEvent, { type: "tool_result" }>;

export type ChatToolStartEvent = ToolStartEvent & ToolDisplay;
export type ChatToolResultEvent = ToolResultEvent & { failed?: boolean };
export type ChatEvent =
  Exclude<AgentEvent, ToolStartEvent | ToolResultEvent> | ChatToolStartEvent | ChatToolResultEvent;

export function toChatEvent(event: AgentEvent, driveName: DriveNamer): ChatEvent {
  if (event.type === "tool_start") return { ...event, ...describeToolCall(event.name, event.args, driveName) };
  if (event.type === "tool_result" && classifyToolStatus(event.result) === "error") return { ...event, failed: true };
  return event;
}
