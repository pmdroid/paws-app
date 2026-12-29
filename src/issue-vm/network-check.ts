import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { errorText, vmProviderCheckSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import {
  addressesOf,
  isLocalNetworkIp,
  isPrivateAddress,
  type DirectNetworkSettings,
} from "../network";
import type { NetworkPlugin } from "../plugins";
import type { VmProviderChecks } from "../vm-provider-checks";
import { issueVmAddress, type VmAddressSource } from "./bootstrap";

const RECENT_CHECK_MS = 10 * 60_000;

/* Why: The VM could not reach Paws, so Paws creates none and shows an admin this message. */
export class IssueVmNetworkError extends Error {}

const CARRIER_NAT = { label: "a VPN", hosts: [], ranges: ["100.64.0.0/10"] };

type IssueVmNetworkCheckOptions = {
  store: Db;
  source: VmAddressSource;
  direct: DirectNetworkSettings;
  // Why: The network can stop or come up between two VMs, so its address is asked again each time.
  refresh?: (() => Promise<unknown>) | undefined;
  checks: Pick<VmProviderChecks, "runVmProviderCheck">;
  resolve?: (host: string) => Promise<readonly string[]>;
  now?: () => number;
};

const allAddresses = async (host: string) =>
  (await lookup(host, { all: true })).map(({ address }) => address);

/* Invariant: Runs before Paws asks a provider for a VM that has to reach this Paws from outside. */
export function createIssueVmNetworkCheck(options: IssueVmNetworkCheckOptions) {
  const { store, source, direct, checks } = options;
  const resolve = options.resolve ?? allAddresses;
  const now = options.now ?? Date.now;
  const listed = addressesOf(direct);

  async function checkKey(plugin: NetworkPlugin) {
    if (!plugin.check) return;
    const id = `network:${plugin.definition.name}`;
    const stored = await store.run((q) => vmProviderCheckSteps(q, id));
    const works = stored?.state === "working" || stored?.state === "limited";
    if (works && now() - stored.checkedAt < RECENT_CHECK_MS) return;
    // Why: A saved refusal can come from one VM's failed join, so ask the network itself.
    const result = await checks.runVmProviderCheck(id);
    if (result?.state === "rejected" || result?.state === "unreachable")
      throw new IssueVmNetworkError(result.message);
  }

  const unreachable = (ip: string) =>
    (isLocalNetworkIp(ip) || isPrivateAddress(ip, [CARRIER_NAT])) && !isPrivateAddress(ip, listed);

  async function checkDirect(url: string, setting: string | null) {
    const host = new URL(url).hostname.replace(/^\[(.*)\]$/, "$1");
    if (isPrivateAddress(host, listed) && !isPrivateAddress(host)) return;
    const found = isIP(host)
      ? [host]
      : await resolve(host).catch((error: unknown) => {
          // Why: This computer's name server may not know a name that VMs can look up.
          journalCaught(error, "issue-vm.network-check.resolve", null);
          return [];
        });
    if (!isPrivateAddress(host) && (found.length === 0 || !found.every(unreachable))) return;
    throw new IssueVmNetworkError(
      `${setting ?? "The address of this Paws"} has the private address ${host}, which VMs outside your network can't reach. Install a network plugin such as Tailscale and save its key, use a public address, or, if VMs reach it through a VPN of your own, list that network under Workspace › Virtual machines.`,
    );
  }

  async function check(provider: string) {
    await options.refresh?.();
    let address;
    try {
      address = issueVmAddress(source, provider);
    } catch (error) {
      throw new IssueVmNetworkError(errorText(error));
    }
    return source.network ? checkKey(source.network) : checkDirect(address.url, address.setting);
  }

  let running: Promise<void> | undefined;
  return (provider: string): Promise<void> => {
    running ??= check(provider).finally(() => {
      running = undefined;
    });
    return running;
  };
}
