import type { PluginDefinition, VmAdapter, VmRunnerBootstrap } from "./api";

export type VmCapacity = Readonly<{ cpu: number; memoryGb: number; diskGb: number }>;
export type VmRate = Readonly<{ hourlyUsd: number; stoppedHourlyUsd: number }>;
export type VmSize = VmCapacity &
  Readonly<{ hourlyUsd: number | null; stoppedHourlyUsd: number | null }>;
export interface VmCatalogue {
  pricesCheckedOn: string | null;
  billedWhile: "awake" | "exists";
  sizes(): readonly VmSize[];
  smallest(wanted: Partial<VmCapacity>): VmSize | null;
  price(size: VmCapacity): VmRate | null;
}
export interface VmProviderPlugin {
  definition: PluginDefinition & { readonly kind: "vm-provider" };
  secret: Readonly<{ name: string; label: string }>;
  capabilities: Readonly<{ sleep: boolean; exec: boolean; snapshot: boolean }>;
  adapter: VmAdapter & { verifyInbound?(name: string): Promise<void> };
  runnerBootstrap: VmRunnerBootstrap | null;
  catalogue: VmCatalogue;
}
