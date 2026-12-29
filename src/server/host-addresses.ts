import { hostAddressesOf, useHostAddresses } from "../core";
import { readSetting, updateSettingSteps, type Db } from "../db";
import { journal } from "../journal";
import type { CodeHostPlugin } from "../plugins";

const SAVED = "code_host.addresses";

/* Invariant: Runs before anything makes a link or a clone address. Paws keeps the addresses of the host it uses, and reads them while its plugin is off. */
export async function startHostAddresses(store: Db, host: CodeHostPlugin | null): Promise<void> {
  const saved = await readSetting(store, SAVED);
  if (!host) {
    if (saved !== null) useHostAddresses(hostAddressesOf(JSON.parse(saved)));
    return;
  }
  const addresses = hostAddressesOf(host.addresses, host.definition.hosts ?? []);
  if (!addresses) journal(`the plugin of ${host.label} gave no usable web addresses`);
  const text = JSON.stringify(addresses);
  if (addresses && text !== saved)
    await store.transaction((q) => updateSettingSteps(q, SAVED, () => text));
  useHostAddresses(addresses);
}
