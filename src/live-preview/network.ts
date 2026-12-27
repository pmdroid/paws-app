import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { addressesOf, networkSchema } from "../network";
import type { NetworkPlugin } from "../plugins";
import type { PreviewNetwork } from "./runtime";

function routeAddress(url: URL): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      timeout: 5000,
    });
    socket.once("error", reject);
    socket.once("timeout", () => socket.destroy(new Error("Cannot determine the runner address.")));
    socket.once("connect", () => {
      const address = socket.localAddress;
      socket.destroy();
      if (address) resolve(address);
      else reject(new Error("Missing runner address."));
    });
  });
}

// Security: The root-owned file comes from VM provisioning. A repository cannot choose a plugin or widen the private ranges.
export async function runnerNetwork(): Promise<PreviewNetwork> {
  let text;
  try {
    text = readFileSync("/etc/paws-runner/network.json", "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  return previewNetworkFrom(JSON.parse(text));
}
export async function previewNetworkFrom(
  { runnerApiUrl, ...values }: { runnerApiUrl: string; network: string; direct?: unknown },
  route = routeAddress,
): Promise<PreviewNetwork> {
  const { network, direct } = networkSchema.parse(values);
  if (network === "direct")
    return {
      address: direct.preview_host ?? (await route(new URL(runnerApiUrl))),
      addresses: addressesOf(direct),
    };
  const entry = new URL("../../packages/plugin-" + network + "/src/index.ts", import.meta.url);
  const module = await import(entry.href);
  const plugin: NetworkPlugin = await module.default({
    apiVersion: 1,
    network: { readSecret: async () => null, settings: async () => ({}) },
  });
  if (plugin.definition.kind !== "network" || plugin.definition.name !== network || !plugin.preview)
    throw new Error("Missing runner network plugin.");
  return { preview: plugin.preview, binary: network };
}
