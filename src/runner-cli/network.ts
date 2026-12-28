import { PLUGIN_API_VERSION, type NetworkPlugin } from "../plugins";

// Security: Load only the named package in the runner archive. Never provide host credentials to it.
export async function loadRunnerNetwork(network: string): Promise<NetworkPlugin> {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(network)) throw new Error("Invalid runner network.");
  const entry = new URL("../../packages/plugin-" + network + "/src/index.ts", import.meta.url);
  const module = await import(entry.href);
  return module.default({
    apiVersion: PLUGIN_API_VERSION,
    network: { readSecret: async () => null, settings: async () => ({}) },
  });
}
