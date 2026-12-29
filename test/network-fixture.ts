import { createTailscalePackage } from "../packages/plugin-tailscale/src/plugin";
import { addressesOf, chooseNetwork, registerNetwork, networkSchema } from "../src/network";
export function tailscalePlugin(read: () => string | null = () => null) {
  return createTailscalePackage({
    apiVersion: 1,
    network: { readSecret: async () => read(), settings: async () => ({}) },
  });
}
export function testNetwork(db: object, home: string, network = "tailscale") {
  const settings = networkSchema.parse({
    network,
    direct: { private: ["10.8.0.0/24", "*.wg.internal"] },
  });
  const plugin = tailscalePlugin();
  registerNetwork(db, home, {
    settings,
    ...(network === "direct" ? {} : { plugin }),
    addresses: addressesOf(settings.direct, network === "direct" ? undefined : plugin),
    choices: ["auto", "direct", "tailscale"],
    urls: [],
    choose: (saved) => chooseNetwork(saved, [plugin], null),
  });
}
export { testTailnet, testTailnetV6 } from "../packages/plugin-tailscale/test-addresses";
