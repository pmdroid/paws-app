import type { PluginDefinition, VmAdapter, VmRunnerBootstrap, VmCreateSpec } from "./api";

import type { VmCatalogue, VmCapacity, VmProviderCatalogue } from "../core";
export type VmLifecyclePolicy = Pick<
  VmProviderCatalogue,
  "namePrefix" | "recheckWake" | "reuseSleeping"
>;
export type { VmCapacity, VmRate, VmSize, VmCatalogue } from "../core";

export interface VmSnapshots {
  saveSnapshot(vm: string, snapshot: string): Promise<void>;
  snapshotState(snapshot: string): Promise<"missing" | "saving" | "ready" | "failed">;
  listSnapshots(prefix: string): Promise<{ name: string; createdAt: number }[]>;
  deleteSnapshot(snapshot: string): Promise<void>;
  isPlanRefusal(error: unknown): boolean;
}

export interface VmProviderPlugin {
  snapshots?: VmSnapshots;
  billing?: {
    readonly installationId: string;
    // Invariant: Server first, followed by up to two other charges. Null means ownership is uncertain.
    listOwned(name: string): Promise<readonly string[] | "not_allocated" | null>;
    // Invariant: Return the original IDs only after verifying every resource is gone, including on a retry.
    deleteOwned(name: string, ids: readonly string[]): Promise<readonly string[]>;
  };
  definition: PluginDefinition & { readonly kind: "vm-provider" };
  checkKey?(
    key: string,
    signal: AbortSignal,
  ): Promise<{
    state: "working" | "limited" | "rejected" | "unreachable";
  }>;
  secret: Readonly<{ name: string; label: string }>;
  capabilities: Readonly<{ sleep: boolean; exec: boolean; snapshot: boolean }>;
  adapter: VmAdapter & {
    verifyInbound?(name: string): Promise<void>;
    createFirstBoot?(
      name: string,
      spec: VmCapacity & Pick<VmCreateSpec, "options"> & { startupData: string },
      operationId: string,
      receipt: {
        issuanceId: string;
        expiresAt: number;
        beforeAllocate(): Promise<void>;
        beforePowerOn(vm: { id: string; name: string }): Promise<void>;
      },
      reporter?: import("./api").VmLifecycleReporter,
    ): Promise<{ name: string; id: string }>;
  };
  runnerBootstrap: VmRunnerBootstrap | null;
  catalogue: VmCatalogue;
}
