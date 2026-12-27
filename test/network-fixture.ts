import { createTailscalePackage } from "../packages/plugin-tailscale/src/plugin";
import { addressesOf, registerNetwork, networkSchema } from "../src/network";
export function tailscalePlugin(read: () => string | null = () => null) {
  return createTailscalePackage({
    apiVersion: 1,
    network: { readSecret: async () => read(), settings: async () => ({}) },
  });
}
export function testNetwork(db: object, home: string) {
  const settings = networkSchema.parse({
    network: "tailscale",
    direct: { private: ["10.8.0.0/24", "*.wg.internal"] },
  });
  const plugin = tailscalePlugin();
  registerNetwork(db, home, {
    settings,
    plugin,
    addresses: addressesOf(settings.direct, plugin),
    choices: ["direct", "tailscale"],
    urls: [],
  });
}
export { testTailnet, testTailnetV6 } from "../packages/plugin-tailscale/test-addresses";
