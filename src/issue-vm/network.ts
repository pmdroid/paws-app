import type { VmNetwork, VmProviderPlugin } from "../plugins";

/* Security: A cloud VM runs agent code, so Paws gives it a runner only after its plugin says the
 * provider's firewall keeps inbound traffic out. A plugin that returns anything else is refused,
 * even when it doesn't throw.
 */
export async function verifyVmNetwork(
  adapter: Pick<VmProviderPlugin["adapter"], "verifyNetwork">,
  name: string,
): Promise<VmNetwork> {
  const network: { inbound?: unknown } | null = await adapter.verifyNetwork(name);
  if (network?.inbound !== "closed")
    throw new Error(`${name}: the VM plugin did not confirm that inbound traffic is closed.`);
  return network as VmNetwork;
}
