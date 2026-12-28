import {
  knownVm,
  type SetupVmPlugin,
  type VmProviderPlugin,
  type VmRunnerBootstrap,
  type VmSnapshots,
} from "../plugins";
import type { ProviderVm, RequestedVmSize } from "../provisioning";
import { issueVmDriverProblem } from "./plugin-driver";
import type { RemoteVmAdapter } from "./remote-vms";
import { supportsVmBilling } from "./resources";

type RemoteExec = Extract<VmRunnerBootstrap, { kind: "remote-exec" }>;
type InstallContext = Parameters<RemoteExec["install"]>[0];
type KeyCheck = { checkKey(): Promise<{ state: "working"; inventory: string }> };

/* Why: A plugin with a ready image for new VMs. Paws falls back to the provider's own image when that one can't start. */
export type ImageVm = Omit<VmProviderPlugin, "checkKey" | "adapter"> &
  KeyCheck & {
    adapter: RemoteVmAdapter &
      Pick<VmProviderPlugin["adapter"], "create"> & {
        imageOptions(values: Readonly<Record<string, unknown>>): {
          runnerImage: boolean;
          standalone: boolean;
        };
      };
  };

/* Why: More steps than a plugin has to offer. Paws needs them to prepare a VM from a snapshot, and to keep its firewall closed around each step. */
export type PreparedVmAdapter = Required<
  Omit<VmProviderPlugin["adapter"], "createFirstBoot" | "exec">
> & {
  exec(
    name: string,
    command: string,
    options?: { timeoutMs?: number },
  ): ReturnType<NonNullable<VmProviderPlugin["adapter"]["exec"]>>;
  inspect(name: string): Promise<ProviderVm | null>;
  createRunnerVm(
    name: string,
    size?: RequestedVmSize,
    request?: { key: string; from?: string | null; ttlSeconds?: number },
  ): ReturnType<VmProviderPlugin["adapter"]["create"]>;
  bootstrap: Omit<RemoteExec, "install"> & {
    install(context: InstallContext & { failureMessage?(): Promise<string> }): Promise<void>;
    prepare(name: string, timeoutMs: number): Promise<void>;
    launch<T>(name: string, enroll: () => Promise<T>, start: () => Promise<void>): Promise<T>;
    withBootstrapFirewall<T>(name: string, action: () => Promise<T>): Promise<T>;
  };
};

export type PreparedVm = Omit<VmProviderPlugin, "checkKey" | "adapter" | "snapshots"> &
  KeyCheck & { adapter: PreparedVmAdapter; snapshots: VmSnapshots };

const works = (...parts: unknown[]) => parts.every((part) => typeof part === "function");

/* Security: Only a provider that Paws knows gets these steps. Any other plugin runs through the general VM interface. */
const own = (definition: VmProviderPlugin["definition"] | undefined, ledger = false) => {
  const known = knownVm(definition?.name);
  return known !== undefined && (known.allocationLedger === true) === ledger;
};

export function isImageVm(plugin: VmProviderPlugin): plugin is VmProviderPlugin & ImageVm {
  const { adapter, checkKey, definition } = plugin as Partial<ImageVm>;
  const { bootstrap } = adapter ?? {};
  return (
    own(definition) &&
    works(checkKey, bootstrap?.install, bootstrap?.start, adapter?.imageOptions) &&
    works(adapter?.create, adapter?.status, adapter?.delete, adapter?.sleep, adapter?.wake) &&
    works(adapter?.exec, adapter?.inspect, adapter?.createIssueVm, adapter?.verifyInbound)
  );
}

export function isPreparedVm(plugin: VmProviderPlugin): plugin is VmProviderPlugin & PreparedVm {
  const { adapter, checkKey, definition, runnerBootstrap, snapshots } =
    plugin as Partial<PreparedVm>;
  const { bootstrap } = adapter ?? {};
  return (
    own(definition) &&
    works(checkKey, snapshots?.saveSnapshot, bootstrap?.prepare, bootstrap?.install) &&
    works(bootstrap?.launch, bootstrap?.withBootstrapFirewall) &&
    runnerBootstrap?.kind === "remote-exec" &&
    works(runnerBootstrap.withBootstrapFirewall) &&
    works(adapter?.create, adapter?.status, adapter?.delete, adapter?.sleep, adapter?.wake) &&
    works(adapter?.exec, adapter?.inspect, adapter?.createRunnerVm) &&
    works(adapter?.closeInbound, adapter?.verifyInbound)
  );
}

/* Why: Its servers cost money until they are deleted. Paws finds, books and deletes them by these parts, so a plugin without them could lose sight of one. */
export function isSetupVm(plugin: VmProviderPlugin): plugin is SetupVmPlugin {
  const { billing, canPlace, catalogue, definition, runnerBootstrap, setup } = plugin;
  return (
    own(definition, true) &&
    definition.vm?.onlyAdminServers === true &&
    definition.vm.namePrefix === knownVm(definition.name)?.namePrefix &&
    works(setup?.note, setup?.values, setup?.save, canPlace) &&
    (!setup?.ready ||
      (issueVmDriverProblem(plugin) === null &&
        runnerBootstrap?.kind === "first-boot" &&
        catalogue.sizes().length > 0 &&
        catalogue.billedWhile === "exists" &&
        supportsVmBilling(billing) &&
        !!billing?.allocation &&
        // Why: Settings from the form can change while Paws runs, so the plugin must be able to tell.
        (setup.firstKeyOnly || works(setup.current))))
  );
}

/* Why: Paws runs these through steps that the general VM interface doesn't have, so a copy without them can't run here. */
export function lacksOwnVmParts(plugin: VmProviderPlugin): boolean {
  return (
    knownVm(plugin.definition.name) !== undefined &&
    !isImageVm(plugin) &&
    !isPreparedVm(plugin) &&
    !isSetupVm(plugin)
  );
}

type Driven<T extends ImageVm | PreparedVm> = Pick<T, "definition" | "catalogue" | "adapter">;

/* Why: Their drivers use more of the adapter than an installed plugin has to offer. */
export function ownVms(plugins: {
  imageVms: readonly Driven<ImageVm>[];
  preparedVms: readonly Driven<PreparedVm>[];
}) {
  return {
    remoteVms: plugins.imageVms.map((plugin) => ({
      ...plugin,
      createWith: (values: Readonly<Record<string, unknown>>) =>
        plugin.adapter.imageOptions(values),
    })),
    preparedVms: plugins.preparedVms,
  };
}

/* Security: A provider that keeps a firewall closed gets it around every step of the runner's install, also when Paws goes on with a start after its own restart. Without the plugin nothing can close it, so nothing runs. */
export function guardVmBootstrap(
  plugins: readonly Pick<VmProviderPlugin, "definition" | "runnerBootstrap">[],
) {
  return async <T>(provider: string, name: string, action: () => Promise<T>): Promise<T> => {
    const plugin = plugins.find(({ definition }) => definition.name === provider);
    if (!plugin) throw new Error("The plugin for this VM is missing.");
    const { runnerBootstrap: bootstrap } = plugin;
    return bootstrap?.kind === "remote-exec" && bootstrap.withBootstrapFirewall
      ? bootstrap.withBootstrapFirewall(name, action)
      : action();
  };
}
