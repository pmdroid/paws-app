import { BlockList, isIP } from "node:net";
import { z } from "zod";
import type { NetworkChoice } from "./choice";
import type { NetworkAddresses, NetworkPlugin } from "../plugins";

export type DirectNetworkSettings = Readonly<{
  private: readonly string[];
  preview_host: string | null;
}>;
export { chooseNetwork, type NetworkChoice } from "./choice";
export {
  runNetworkCommand,
  createNetworkAddress,
  type NetworkAddress,
  type NetworkAddressState,
} from "./computer";

const domain =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const validHost = (host: string) => !!isIP(host) || domain.test(host);
function subnet(range: string) {
  const [ip, width, ...rest] = range.split("/");
  const family = isIP(ip ?? "");
  if (
    !ip ||
    !family ||
    !width ||
    rest.length ||
    !/^\d{1,3}$/.test(width) ||
    Number(width) > (family === 4 ? 32 : 128)
  )
    return null;
  const list = new BlockList();
  list.addSubnet(ip, Number(width), family === 4 ? "ipv4" : "ipv6");
  return list;
}
export const networkSchema = z.strictObject({
  network: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .default("auto"),
  direct: z
    .strictObject({
      private: z
        .array(
          z
            .string()
            .refine((x) => (x.startsWith("*.") ? domain.test(x.slice(2)) : subnet(x) !== null)),
        )
        .max(128)
        .default([]),
      preview_host: z.string().refine(validHost).nullable().default(null),
    })
    .prefault({}),
});
export const networkLabel = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
export type NetworkSettings = z.output<typeof networkSchema>;
export function addressesOf(
  settings: DirectNetworkSettings,
  plugin?: NetworkPlugin,
): NetworkAddresses[] {
  return [
    {
      label: "a private network you listed",
      hosts: settings.private.filter((x) => x.startsWith("*.")),
      ranges: settings.private.filter((x) => !x.startsWith("*.")),
    },
    ...(plugin?.addresses ? [plugin.addresses] : []),
  ];
}
const inside = (ip: string, ranges: readonly string[]) =>
  ranges.some((range) => subnet(range)?.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6"));
/* Why: Only computers on the same local network can reach such an address. */
export const isLocalNetworkIp = (host: string) =>
  isIP(host) !== 0 && inside(host, ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]);
const loopback = [subnet("127.0.0.0/8")!, subnet("::1/128")!];
export function isPrivateAddress(
  target: string,
  networks: readonly NetworkAddresses[] = [],
): boolean {
  const address = target
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
  const ip = isIP(address);
  if (!ip)
    return (
      address === "localhost" ||
      (domain.test(address) &&
        networks.some((n) =>
          n.hosts.some(
            (pattern) =>
              pattern.startsWith("*.") && address.endsWith(pattern.slice(1).toLowerCase()),
          ),
        ))
    );
  const family = ip === 4 ? "ipv4" : "ipv6";
  return (
    loopback.some((list) => list.check(address, family)) ||
    networks.some((n) => inside(address, n.ranges))
  );
}
export function directPreviewUrl({
  address,
  port,
  path = "/",
}: {
  address: string;
  port: number;
  path?: string;
}) {
  if (
    !validHost(address) ||
    !/^\/[^\\\s]*$/.test(path) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  )
    throw new Error("Invalid preview address.");
  return `http://${isIP(address) === 6 ? "[" + address + "]" : address}:${port}${path}`;
}
export type InstallationNetwork = {
  settings: NetworkSettings;
  plugin?: NetworkPlugin;
  choices: readonly string[];
  addresses: readonly NetworkAddresses[];
  urls: readonly (string | null)[];
  /* Why: What these saved settings lead to at the next start. */
  choose(saved: NetworkSettings): Promise<NetworkChoice>;
};
const installations = new WeakMap<object, InstallationNetwork>();
const homes = new Map<string, InstallationNetwork>();
export function registerNetwork(store: object, home: string, network: InstallationNetwork) {
  installations.set(store, network);
  homes.set(home, network);
}
export function networkFor(owner: object | string) {
  return typeof owner === "string" ? homes.get(owner) : installations.get(owner);
}
export function networkCheck(network: InstallationNetwork) {
  const invalid = network.urls
    .filter((url): url is string => url !== null)
    .some((value) => {
      const url = URL.parse(value);
      return (
        !url ||
        url.username ||
        url.password ||
        !(
          url.protocol === "https:" ||
          (url.protocol === "http:" && isPrivateAddress(url.hostname, network.addresses))
        )
      );
    });
  return {
    ok: !invalid,
    detail: invalid
      ? "Use HTTPS or HTTP on localhost or a private network you listed."
      : (network.plugin?.definition.name ?? "Direct"),
  };
}
