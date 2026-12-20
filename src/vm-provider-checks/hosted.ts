import type { Boat } from "../provisioning";
import type { VmProviderKeyCheck } from "./checks";
import { failedKeyCheck } from "./exe-dev";

export function boatKeyCheck(boat: Pick<Boat, "listVms">): VmProviderKeyCheck {
  return async () => {
    try {
      const sandboxes = await boat.listVms();
      return {
        state: "working",
        message: "boat accepted the key.",
        facts: [
          { name: "key", text: "boat accepted the key", level: "ok" },
          vmsFact(sandboxes, "sandbox", "sandboxes"),
        ],
      };
    } catch (error) {
      return failedKeyCheck("boat", error);
    }
  };
}

function vmsFact(vms: readonly { state: string }[], one: string, many: string) {
  const stopped = vms.filter((vm) => vm.state !== "running").length;
  return {
    name: "vms",
    text: `${vms.length} ${vms.length === 1 ? one : many}, ${stopped} not running`,
    level: "ok",
  } as const;
}
