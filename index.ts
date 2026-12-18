import { settings, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { cfgMotionResolved } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { registerFloorplan } from "./commands.ts";
import { draftArchitecture } from "./draft.ts";

export default function floorplan(pi: ExtensionAPI) {
  registerFloorplan(pi, draftArchitecture, () => cfgMotionResolved.get(settings).spinnerInterval);
}
