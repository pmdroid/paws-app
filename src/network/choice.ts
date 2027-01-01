import { journalCaught } from "../journal";
import type { NetworkPlugin } from "../plugins";
import {
  addressesOf,
  isLocalNetworkIp,
  isPrivateAddress,
  networkLabel as label,
  type NetworkSettings,
} from ".";

/* Invariant: `reason` is a whole sentence that an admin reads next to the network. */
export type NetworkChoice = Readonly<{ network: string; reason: string }>;

const names = (plugins: readonly NetworkPlugin[], joiner: string) =>
  plugins.map(({ definition }) => label(definition.name)).join(joiner);

async function ready({ definition, join }: NetworkPlugin): Promise<boolean> {
  try {
    return (await join?.configured()) ?? true;
  } catch (error) {
    // Why: A key that can't be read is still a saved key. Direct would hide the problem, and the check before a VM names it.
    journalCaught(error, "network.choose.ready", definition.name);
    return true;
  }
}

export async function chooseNetwork(
  { network, direct }: NetworkSettings,
  plugins: readonly NetworkPlugin[],
  enrollmentUrl: string | null,
): Promise<NetworkChoice> {
  const stay = (reason: string) => ({ network: "direct", reason });
  if (network === "direct") return stay("An admin chose Direct.");
  if (network !== "auto")
    return plugins.some(({ definition }) => definition.name === network)
      ? { network, reason: `An admin chose ${label(network)}.` }
      : stay(`An admin chose ${label(network)}, but its plugin isn't installed.`);
  if (plugins.length === 0) return stay("No network plugin is installed.");
  const usable = [];
  for (const plugin of plugins) if (await ready(plugin)) usable.push(plugin);
  const [plugin, ...others] = usable;
  if (!plugin) return stay(`No key is saved for ${names(plugins, " or ")}.`);
  if (others.length > 0)
    return stay(`Several networks are ready to use: ${names(usable, ", ")}. Choose one.`);
  const id = plugin.definition.name;
  const host = enrollmentUrl && new URL(enrollmentUrl).hostname.replace(/^\[(.*)\]$/, "$1");
  if (host && !isPrivateAddress(host, plugin.addresses ? [plugin.addresses] : [])) {
    if (isPrivateAddress(host, addressesOf(direct)))
      return stay(
        `PAWS_RUNNER_ENROLLMENT_URL is in a private network you listed. Choose ${label(id)} to use it instead.`,
      );
    if (!isLocalNetworkIp(host))
      return stay(
        `PAWS_RUNNER_ENROLLMENT_URL has an address outside ${label(id)}. Choose ${label(id)} to use it instead.`,
      );
  }
  return {
    network: id,
    reason: `${label(id)} is installed${plugin.join ? " and has its key" : ""}.`,
  };
}
