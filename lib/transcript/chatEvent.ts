// What the web chat stream sends: the runner's events, each tool call with the label and summary the server wrote,
// since only it can name drives. Dependency-free, so the browser's reducers share the type.
import type { AgentEvent } from "@/lib/agent/runner";
import { describeToolCall, type DriveNamer, type ToolDisplay } from "./toolDisplay";

type ToolStartEvent = Extract<AgentEvent, { type: "tool_start" }>;

export type ChatToolStartEvent = ToolStartEvent & ToolDisplay;
export type ChatEvent = Exclude<AgentEvent, ToolStartEvent> | ChatToolStartEvent;

export function toChatEvent(event: AgentEvent, driveName: DriveNamer): ChatEvent {
  return event.type === "tool_start" ? { ...event, ...describeToolCall(event.name, event.args, driveName) } : event;
}
