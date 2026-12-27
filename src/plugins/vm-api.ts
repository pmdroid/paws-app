import type {
  PluginDefinition,
  VmAdapter,
  VmRunnerBootstrap,
  VmCreateSpec,
  PluginSettingsSpec,
} from "./api";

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

/* Why: A plugin whose one form serves the whole installation. The plugin keeps and checks the settings, and Paws decides who may open the form. */
export type VmPluginSetup = Readonly<{
  // Why: Old way, read until the next plugin API version. Declare the form in the definition's `settings`.
  description?: PluginSettingsSpec;
  // Why: The operator manages the settings, so the form only takes the first key.
  firstKeyOnly: boolean;
  // Invariant: False without usable settings. Paws then starts no driver, and an open bill stays open.
  ready: boolean;
  size: Readonly<{ vcpus: number; memoryGb: number; diskGb: number }> | null;
  // Invariant: Paws passes the text saved as "setup", under its lock, right before it opens a bill. False stops the create.
  current?: ((saved: string | null) => boolean) | undefined;
  note(): string;
  // Why: A name the form has no field for is never shown. It only makes a form opened before it changed out of date, as after a new key.
  values(): Promise<Record<string, string | boolean | null>>;
  // Invariant: Returns why it saved nothing, in words for the admin, or null. It gets every setting, "" for an empty one, and a secret under its ID only when the admin typed one. `shown` is what values() returned for the form, so a save over someone else's change can be refused.
  save(
    values: Readonly<Record<string, string | boolean>>,
    shown?: Readonly<Record<string, string | boolean | null>>,
  ): Promise<string | null>;
}>;

export interface VmProviderPlugin {
  setup?: VmPluginSetup;
  snapshots?: VmSnapshots;
  // Invariant: Only first-boot plugins may set this. Read before a create, its paid request and its power-on. False stops new VMs, never the cleanup of existing ones.
  canPlace?(): boolean;
  billing?: {
    readonly installationId: string;
    // Why: Hetzner's allocations predate this interface. Their records name the server type and location, and open only after the plugin's own checks, right before the paid request.
    readonly allocation?: Readonly<{ serverType: string; location: string }>;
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
  // Why: Old way, read until the next plugin API version. Declare a "token" slot in the definition's `settings.secrets`.
  secret?: Readonly<{ name: string; label: string }>;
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

export type SetupVmPlugin = VmProviderPlugin & { setup: VmPluginSetup; canPlace(): boolean };
