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

export type ExeDevVm = Omit<VmProviderPlugin, "checkKey" | "adapter"> &
  KeyCheck & {
    adapter: RemoteVmAdapter & Pick<VmProviderPlugin["adapter"], "create">;
  };

/* Why: More steps than a plugin has to offer. Paws needs them to prepare a Boat VM, and to close its firewall around each one. */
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

export type BoatVm = Omit<VmProviderPlugin, "checkKey" | "adapter" | "snapshots"> &
  KeyCheck & { adapter: PreparedVmAdapter; snapshots: VmSnapshots };

const works = (...parts: unknown[]) => parts.every((part) => typeof part === "function");

export function isExeDevVm(plugin: VmProviderPlugin): plugin is VmProviderPlugin & ExeDevVm {
  const { adapter, checkKey, definition } = plugin as Partial<ExeDevVm>;
  const { bootstrap } = adapter ?? {};
  return (
    definition?.name === "exe-dev" &&
    works(checkKey, bootstrap?.install, bootstrap?.start) &&
    works(adapter?.create, adapter?.status, adapter?.delete, adapter?.sleep, adapter?.wake) &&
    works(adapter?.exec, adapter?.inspect, adapter?.createIssueVm, adapter?.verifyInbound)
  );
}

export function isBoatVm(plugin: VmProviderPlugin): plugin is VmProviderPlugin & BoatVm {
  const { adapter, checkKey, definition, snapshots } = plugin as Partial<BoatVm>;
  const { bootstrap } = adapter ?? {};
  return (
    definition?.name === "boat" &&
    works(checkKey, snapshots?.saveSnapshot, bootstrap?.prepare, bootstrap?.install) &&
    works(bootstrap?.launch, bootstrap?.withBootstrapFirewall) &&
    works(adapter?.create, adapter?.status, adapter?.delete, adapter?.sleep, adapter?.wake) &&
    works(adapter?.exec, adapter?.inspect, adapter?.createRunnerVm) &&
    works(adapter?.closeInbound, adapter?.verifyInbound)
  );
}

/* Why: Its servers cost money until they are deleted. Paws finds, books and deletes them by these parts, so a plugin without them could lose sight of one. */
export function isHetznerVm(plugin: VmProviderPlugin): plugin is SetupVmPlugin {
  const { billing, canPlace, catalogue, definition, runnerBootstrap, setup } = plugin;
  return (
    definition.name === "hetzner" &&
    definition.vm?.namePrefix === knownVm("hetzner")?.namePrefix &&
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
  const { name } = plugin.definition;
  return (
    (name === "exe-dev" && !isExeDevVm(plugin)) ||
    (name === "boat" && !isBoatVm(plugin)) ||
    (name === "hetzner" && !isHetznerVm(plugin))
  );
}

type Driven<T extends ExeDevVm | BoatVm> = Pick<T, "definition" | "catalogue" | "adapter"> | null;

/* Why: Their drivers use more of the adapter than an installed plugin has to offer. */
export function ownVms({ exeDev, boat }: { exeDev: Driven<ExeDevVm>; boat: Driven<BoatVm> }) {
  return {
    remoteVms: exeDev
      ? [
          {
            ...exeDev,
            createWith: (values: Readonly<Record<string, unknown>>) => ({
              runnerImage: values.exeDevImage === true,
              standalone: values.exeDevStandalone === true,
            }),
          },
        ]
      : [],
    preparedVms: boat ? [boat] : [],
  };
}
