import { createBoatVmPlugin } from "../src/plugins";
import { isProvisioningError, type FakeBoat } from "../src/provisioning";

/** Wrap the existing mutable test transport without capturing methods replaced by a test. */
export function fakeBoatAdapter(
  boat: FakeBoat,
  verifyInboundPolicy: (name: string, requireEnforced: boolean) => Promise<void> = async () => {},
) {
  return createBoatVmPlugin(
    {
      ...boat,
      getVm: (name) => boat.getVm(name),
      resumeVm: (name) => boat.resumeVm(name),
      execVm: (name, command, options) => boat.execVm(name, command, options),
      listVms: async () => [],
      verifyInboundPolicy: (name, required) => verifyInboundPolicy(name, required),
    },
    (error) => isProvisioningError(error) && error.code === "missing",
  ).adapter;
}
