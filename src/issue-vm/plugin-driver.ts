import { readVmPluginOptions } from "../config";
import { issueVmByIdSteps, issueVmSpendSettingsSteps, readSettingSectionsSteps } from "../db";
import type { VmProviderPlugin } from "../plugins";
import {
  ACCOUNT_HOMES_TMPFS_COMMAND,
  ProvisioningError,
  isBootstrapError,
  isProvisioningError,
  type BootstrapClock,
  type ExeDevBootstrap,
} from "../provisioning";
import { createProviderIssueVmDriver, type IssueVmDriverOptions } from "./driver";
import { createExeDevIssueVms, type IssueExeDevVmAdapter } from "./exe-dev";
import { createFirstBootIssueVmDriver } from "./first-boot";
import { ISSUE_VM_REFUSED_STATUSES, PluginVmRefusal } from "./admission";
import type { PreparedSnapshots } from "./boat";
import type { pluginBilling } from "./plugin-billing";
import { WakeCheckError } from "./wake-error";

export type InstalledVmDrivers = {
  providers: readonly VmProviderPlugin[];
  startupVmOptions?: unknown;
  bootstrap(provider: VmProviderPlugin): Promise<ExeDevBootstrap>;
  runnerVersion?: string;
};

export function issueVmDriverProblem(plugin: VmProviderPlugin): string | null {
  const { adapter, runnerBootstrap: boot, definition } = plugin;
  if (typeof adapter.verifyInbound !== "function")
    return "The plugin cannot verify inbound access.";
  if (typeof adapter.status !== "function" || typeof adapter.delete !== "function")
    return "The plugin cannot inspect and remove VMs.";
  if (!/^[a-z][a-z0-9-]{0,35}-$/.test(definition.vm?.namePrefix ?? "paws-"))
    return "The plugin has an invalid VM name prefix.";
  if (boot?.kind === "first-boot") {
    try {
      if (
        typeof adapter.createFirstBoot !== "function" ||
        typeof boot.render !== "function" ||
        boot.plan().startPoweredOff !== true
      )
        return "The plugin cannot confirm a protected first boot.";
      return plugin.catalogue.sizes().length ? null : "The plugin offers no VM sizes.";
    } catch {
      return "The plugin could not report its first-boot configuration.";
    }
  }
  if (
    boot?.kind !== "remote-exec" ||
    typeof boot.install !== "function" ||
    typeof adapter.create !== "function" ||
    typeof adapter.exec !== "function"
  )
    return "The plugin cannot install a runner.";
  if (plugin.capabilities.sleep && (!adapter.sleep || !adapter.wake))
    return "The plugin cannot suspend and resume a VM.";
  return null;
}

export function verifyRemoteWake(adapter: Pick<IssueExeDevVmAdapter, "verifyInbound" | "exec">) {
  return async (name: string) => {
    try {
      // Security: Only the built-in exe.dev client has no check. Its VMs' web proxy is private by default, and Paws never makes it public. issueVmDriverProblem refuses an installed plugin without one.
      await adapter.verifyInbound?.(name);
      const result = await adapter.exec(name, ACCOUNT_HOMES_TMPFS_COMMAND, { timeoutMs: 60_000 });
      if (result.exitCode !== 0) throw new Error("Account homes are not in memory.");
    } catch (cause) {
      throw new WakeCheckError(
        `${name}: could not verify inbound access and memory-only account homes.`,
        cause,
      );
    }
  };
}

// Why: A package reports HTTP status without a Paws error class. Keep the VM until cleanup confirms deletion.
async function allocating<T>(create: () => Promise<T>) {
  try {
    return await create();
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === "number" && ISSUE_VM_REFUSED_STATUSES.includes(status))
      throw new PluginVmRefusal(status);
    throw error;
  }
}

export function installedVmDriver(
  plugin: VmProviderPlugin,
  options: Omit<IssueVmDriverOptions, "getVm" | "snapshot"> & {
    billing: ReturnType<typeof pluginBilling>;
    runnerVersion?: string;
    clock?: BootstrapClock;
    prepared?: PreparedSnapshots;
    loadBootstrap(): Promise<ExeDevBootstrap>;
    remember(name: string, id: string): Promise<void>;
    startupVmOptions?: unknown;
  },
) {
  const { adapter, runnerBootstrap: boot, definition, catalogue } = plugin;
  if (!boot || issueVmDriverProblem(plugin)) return null;
  const { billing } = options;
  async function createOptions(name: string) {
    const spec = definition.vm?.settings;
    if (!spec && !plugin.capabilities.snapshot) return {};
    const id = name.slice((definition.vm?.namePrefix ?? "paws-").length).toUpperCase();
    // Security: Select the workspace from the VM claim and pass only the declared, non-secret fields.
    return options.store.run(function* (q) {
      const vm = yield* issueVmByIdSteps(q, id);
      if (!vm || vm.provider !== definition.name) throw new Error("Missing VM provider claim.");
      const sections = spec?.restartRequired
        ? { vm_options: options.startupVmOptions }
        : yield* readSettingSectionsSteps(q, ["vm_options"]);
      const values = spec
        ? readVmPluginOptions(sections, definition.name, spec, vm.workspaceId)
        : {};
      const admin = plugin.capabilities.snapshot
        ? (yield* issueVmSpendSettingsSteps(q, vm.workspaceId))?.snapshots[definition.name]
        : null;
      if (spec?.fields.some((f) => f.required && !Object.hasOwn(values, f.id)))
        throw new Error("VM provider settings are incomplete.");
      return { ...(spec ? { options: values } : {}), ...(admin ? { snapshot: admin } : {}) };
    });
  }
  if (boot.kind === "first-boot") {
    const runnerVersion = boot.runnerVersion ?? options.runnerVersion;
    if (!runnerVersion || !adapter.createFirstBoot) return null;
    const lateReserve = billing.enabled && !!plugin.billing?.allocation;
    return createFirstBootIssueVmDriver({
      allocationLedger: billing.enabled,
      ...options,
      runnerVersion,
      bootstrap: boot,
      adapter: {
        status: (name) => adapter.status(name),
        delete: (name) => adapter.delete(name),
        async createFirstBoot(name, spec, key, receipt, reporter, call) {
          const configured = { ...spec, ...(await createOptions(name)) };
          const reserve = () => billing.reserve(name, configured, call);
          let confirm = lateReserve ? undefined : await reserve();
          return allocating(() =>
            adapter.createFirstBoot!(
              name,
              configured,
              key,
              {
                ...receipt,
                async beforeAllocate() {
                  await receipt.beforeAllocate();
                  if (lateReserve) confirm = await reserve();
                },
                async beforePowerOn(vm) {
                  if (lateReserve && !confirm)
                    throw new Error("The plugin never reserved this VM.");
                  await confirm?.(vm);
                  await receipt.beforePowerOn(vm);
                },
              },
              reporter,
            ),
          );
        },
      },
      verifyInbound: (name) => adapter.verifyInbound!(name),
      size: catalogue,
      namePrefix: definition.vm?.namePrefix,
      canCreate: () => plugin.canPlace?.() ?? true,
    });
  }
  async function inspect(name: string) {
    const state = await adapter.status(name);
    return state === "missing" ? null : { state, status: state };
  }
  const remote: IssueExeDevVmAdapter = {
    async createIssueVm(name, size, key, _image, reporter, call) {
      const configured = { ...size, ...(await createOptions(name)) };
      const chosen = plugin.capabilities.snapshot
        ? (configured.snapshot ?? configured.options?.snapshot)
        : null;
      let prepared =
        !billing.enabled &&
        plugin.capabilities.snapshot &&
        !chosen &&
        configured.options?.prepareSnapshot !== false
          ? await options.prepared?.find(configured.options)
          : null;
      const snapshot = chosen || prepared;
      const spec = typeof snapshot === "string" ? { ...configured, snapshot } : configured;
      const confirm = await billing.reserve(name, configured, call);
      const vm = await allocating(async () => {
        _image.beforeCreate();
        try {
          return await adapter.create(name, spec, key, reporter);
        } catch (error) {
          if (!prepared) throw error;
          const missing = isProvisioningError(error) && error.code === "missing";
          if (
            (!missing && !(error instanceof Error && "status" in error && error.status === 404)) ||
            (await plugin.snapshots?.snapshotState(prepared)) !== "missing" ||
            (await adapter.status(name)) !== "missing"
          )
            throw error;
          await options.prepared?.reject(prepared, "missing");
          prepared = null;
          _image.beforeFallback();
          return adapter.create(name, configured, `${key}-base`, reporter);
        }
      });
      if (vm.name !== name || !vm.id) throw new Error("The provider returned the wrong VM.");
      await confirm?.(vm);
      await adapter.closeInbound?.(name);
      await adapter.verifyInbound!(name);
      const from = prepared;
      if (!from) return { vm, image: "no" };
      return {
        vm,
        image: "yes",
        async checkImage(bootstrap) {
          try {
            await bootstrap.checkImage(name);
          } catch (error) {
            if (isBootstrapError(error) && !isProvisioningError(error.cause))
              await options.prepared?.reject(from, "invalid");
            throw error;
          }
        },
      };
    },
    inspect,
    status: (name) => adapter.status(name),
    exec: (name, command, call) => adapter.exec!(name, command, call),
    sleep: (name, reporter) => adapter.sleep!(name, reporter),
    wake: (name, reporter) => adapter.wake!(name, reporter),
    delete: (name, reporter) => adapter.delete(name, reporter),
    verifyInbound: (name) => adapter.verifyInbound!(name),
    bootstrap: {
      ...boot,
      async start(runner) {
        await runner.stageToken();
        await runner.joinTailnet();
        const enrolled = await runner.enroll();
        await runner.start();
        return enrolled;
      },
    },
  };
  const vms = createExeDevIssueVms({
    ...options,
    adapter: remote,
    loadSettings: async () => ({ exeDevImage: false, exeDevStandalone: false }),
  });
  return createProviderIssueVmDriver(
    {
      ...definition.vm,
      id: definition.name,
      ...(billing.enabled ? { allocationLedger: true } : {}),
      label: definition.vm?.label ?? definition.name,
      catalogue,
      recheckWake: definition.vm?.recheckWake ?? true,
      reuseSleeping: plugin.capabilities.sleep && definition.vm?.reuseSleeping !== false,
    },
    vms,
    {
      ...options,
      snapshot: () => null,
      verifyWake: verifyRemoteWake(remote),
      async getVm(name) {
        const vm = await inspect(name);
        if (!vm) throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
        return { name, ...vm };
      },
    },
  );
}
