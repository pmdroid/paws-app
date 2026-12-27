import { createBoatVmPlugin } from "../packages/plugin-boat/src/plugin";
import { isProvisioningError, type FakeBoat } from "../src/provisioning";

export function fakeBoatPlugin(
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
  );
}

export function fakeBoatAdapter(...args: Parameters<typeof fakeBoatPlugin>) {
  return fakeBoatPlugin(...args).adapter;
}
