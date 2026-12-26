import type { PluginDefinition, VmAdapter, VmRunnerBootstrap } from "./api";

import type { VmCatalogue } from "../core";
export type { VmCapacity, VmRate, VmSize, VmCatalogue } from "../core";

export interface VmProviderPlugin {
  definition: PluginDefinition & { readonly kind: "vm-provider" };
  secret: Readonly<{ name: string; label: string }>;
  capabilities: Readonly<{ sleep: boolean; exec: boolean; snapshot: boolean }>;
  adapter: VmAdapter & { verifyInbound?(name: string): Promise<void> };
  runnerBootstrap: VmRunnerBootstrap | null;
  catalogue: VmCatalogue;
}
