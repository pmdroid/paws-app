import { BlockList, isIP } from "node:net";

const nonPublic = new BlockList();
for (const entry of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
]) {
  const [network, width] = entry.split("/") as [string, string];
  nonPublic.addSubnet(network, Number(width), isIP(network) === 6 ? "ipv6" : "ipv4");
}
const unicast = new BlockList();
unicast.addSubnet("2000::", 3, "ipv6");

/* Security: True only for an address on the public internet. Private, loopback, link-local and tailnet addresses are refused. */
export function publicAddress(ip: { address: string; family: number }) {
  if (ip.family === 4 && isIP(ip.address) === 4) return !nonPublic.check(ip.address, "ipv4");
  if (ip.family === 6 && isIP(ip.address) === 6)
    return unicast.check(ip.address, "ipv6") && !nonPublic.check(ip.address, "ipv6");
  return false;
}
