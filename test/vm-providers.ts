import { boatCatalogue } from "../packages/plugin-boat/src/catalogue";
import { boatVmDefinition } from "../packages/plugin-boat/src/plugin";
import { exeDevCatalogue } from "../packages/plugin-exe-dev/src/catalogue";
import { exeDevVmDefinition } from "../packages/plugin-exe-dev/src/plugin";
import { hetznerCatalogue } from "../packages/plugin-hetzner/src/catalogue";
import { hetznerVmDefinition } from "../packages/plugin-hetzner/src/plugin";
import type { VmProviderCatalogue } from "../src/core";
import { ownVms, type BoatVm, type ExeDevVm } from "../src/issue-vm/own-vms";
import { buildIssueVmProviders } from "../src/issue-vm/resources";

export { boatVmDefinition, exeDevVmDefinition };
const exeDev = { definition: exeDevVmDefinition, catalogue: exeDevCatalogue };
const boat = { definition: boatVmDefinition, catalogue: boatCatalogue };

/* Why: What a Paws with all three of its own VM plugins installed offers. */
export const TEST_VMS: readonly VmProviderCatalogue[] = buildIssueVmProviders(
  [],
  [exeDev, boat, { definition: hetznerVmDefinition, catalogue: hetznerCatalogue() }],
);
export const testVm = (id: string) => TEST_VMS.find((vm) => vm.id === id)!;

export const testOwnVms = (adapters: { exeDev: ExeDevVm["adapter"]; boat: BoatVm["adapter"] }) =>
  ownVms({
    exeDev: { ...exeDev, adapter: adapters.exeDev },
    boat: { ...boat, adapter: adapters.boat },
  });
