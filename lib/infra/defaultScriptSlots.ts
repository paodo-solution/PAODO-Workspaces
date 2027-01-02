// The places every script shares, MCP terminals and drive terminals alike. On `global`, so every route bundle
// counts against the same ceiling.
import { capacityProfile } from "./capacityProfile";
import { globalSingleton } from "./globalSingleton";
import { hasMemoryRoom } from "./hostMemory";
import { Slots } from "./slots";

export const defaultScriptSlots = globalSingleton(
  "scriptSlots",
  () => new Slots(capacityProfile.maxConcurrentScripts, () => hasMemoryRoom()),
);
