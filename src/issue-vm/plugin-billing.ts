import { readVmPluginOptions } from "../config";
import {
  issueVmByIdSteps,
  issueVmSpendSettingsSteps,
  lockPluginPackagesSteps,
  lockSettingSectionsSteps,
  pluginPackagesSteps,
  readSettingSectionsSteps,
  vmAllocationForUpdateSteps,
  type Db,
} from "../db";
import type { VmProviderPlugin } from "../plugins";
import type { IssueVmCall, IssueVmDriver } from "./lifecycle";
import { supportsVmBilling } from "./resources";
import {
  finishIssueVmAllocation,
  recordIssueVmAllocation,
  reserveIssueVmAllocation,
} from "./vm-allocation";

type Size = {
  snapshot?: string;
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  options?: Readonly<Record<string, string | boolean>>;
};

async function receipt<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch {
    throw new Error("The VM provider could not verify its billed resources.");
  }
}

function identity(ids: readonly string[]) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 3 ||
    Array.from(ids).some((id) => typeof id !== "string" || !id)
  )
    throw new Error("The provider must identify one to three billed resources.");
  // Invariant: The inventory columns are either all null (unknown) or all set.
  return { serverId: ids[0]!, primaryIpv4Id: ids[1] ?? "", primaryIpv6Id: ids[2] ?? "" };
}

export function pluginBilling(plugin: VmProviderPlugin, store: Db, now: () => number) {
  const { billing, definition, catalogue } = plugin;
  const provider = definition.name;
  const prefix = definition.vm?.namePrefix ?? "paws-";
  const lifetime = catalogue.billedWhile === "exists";
  const enabled = lifetime && supportsVmBilling(billing);
  const installation = billing?.installationId;
  const claim = (vmId: string, call: IssueVmCall) => {
    call.signal.throwIfAborted();
    return { vmId, provider, generation: call.generation, now: now() };
  };

  async function reserve(name: string, size: Size, call?: IssueVmCall) {
    if (!lifetime) return;
    if (!enabled || !billing || !installation || !call)
      throw new Error("The VM plugin cannot verify billing.");
    const vmId = name.slice(prefix.length).toUpperCase();
    const { cpu, memoryGb, diskGb } = size;
    if (!cpu || !memoryGb || !diskGb) throw new Error("Missing VM size.");
    const price = catalogue.price({ cpu, memoryGb, diskGb });
    if (!price || !Number.isFinite(price.hourlyUsd) || price.hourlyUsd !== price.stoppedHourlyUsd)
      throw new Error("Missing lifetime price.");
    const reserved = await reserveIssueVmAllocation(store, {
      ...claim(vmId, call),
      installationId: "plugin:" + installation,
      serverType: name,
      location: provider,
      rate: Math.ceil(price.hourlyUsd * 1_000_000),
      settingsCurrent: function* (q) {
        yield* lockPluginPackagesSteps(q);
        const installed = (yield* pluginPackagesSteps(q)).filter(
          (p) => p.kind === "vm-provider" && p.pluginId === provider,
        );
        if (
          installed.at(-1)?.version !== definition.implementationVersion ||
          billing?.installationId !== installation
        )
          return false;
        const current = catalogue.price({ cpu, memoryGb, diskGb });
        if (current?.hourlyUsd !== price.hourlyUsd || current.stoppedHourlyUsd !== price.hourlyUsd)
          return false;
        const form = definition.vm?.settings;
        const vm = yield* issueVmByIdSteps(q, vmId);
        if (!vm) return false;
        if (plugin.capabilities.snapshot) {
          const admin = (yield* issueVmSpendSettingsSteps(q, vm.workspaceId))?.snapshots[provider];
          if ((admin || undefined) !== size.snapshot) return false;
        }
        if (!form) return true;
        yield* lockSettingSectionsSteps(q);
        const sections = yield* readSettingSectionsSteps(q, ["vm_options"]);
        return (
          JSON.stringify(readVmPluginOptions(sections, provider, form, vm.workspaceId)) ===
          JSON.stringify(size.options)
        );
      },
    });
    if (!reserved.ok) throw new Error(`VM allocation refused: ${reserved.reason}.`);
    call.signal.throwIfAborted();
    return async (vm: { name: string; id: string }) => {
      const seen = await receipt(() => billing.listOwned(name));
      if (
        vm.name !== name ||
        !Array.isArray(seen) ||
        vm.id !== seen[0] ||
        !(await recordIssueVmAllocation(store, { ...claim(vmId, call), identity: identity(seen) }))
      )
        throw new Error("Unable to confirm the billed resources for this VM.");
    };
  }

  function guard(driver: IssueVmDriver): IssueVmDriver {
    return {
      ...driver,
      ...(lifetime ? { retireInsteadOfSleep: true } : {}),
      ...(lifetime && !enabled
        ? { placementProblem: "The plugin cannot verify VM billing and deletion." }
        : {}),
      async delete(vmId, call) {
        const row = await store.transaction((q) => vmAllocationForUpdateSteps(q, vmId));
        if (!row) {
          // Why: An older version billed only for awake time, so its VMs have no lifetime reservation.
          if (!enabled || (await driver.present?.(vmId, call)) !== false)
            await driver.delete(vmId, call);
          return;
        }
        if (row.endedAt !== null) return;
        if (
          !billing ||
          !enabled ||
          row.installationId !== "plugin:" + billing.installationId ||
          row.location !== provider ||
          row.serverType !== prefix + vmId.toLowerCase()
        )
          throw new Error("Restore the original VM provider installation to confirm deletion.");
        const name = row.serverType;
        let ids: readonly string[];
        if (!row.serverId) {
          const seen = await receipt(() => billing.listOwned(name));
          if (seen === "not_allocated") {
            if (
              await finishIssueVmAllocation(store, {
                ...claim(vmId, call),
                proof: { kind: "not_allocated" },
              })
            )
              return;
            throw new Error("The VM allocation changed.");
          }
          if (!Array.isArray(seen))
            throw new Error("The provider could not verify ownership. Billing remains open.");
          ids = [...seen];
        } else ids = [row.serverId, row.primaryIpv4Id!, row.primaryIpv6Id!].filter(Boolean);
        if (
          !(await recordIssueVmAllocation(store, { ...claim(vmId, call), identity: identity(ids) }))
        )
          throw new Error("The VM deletion claim changed.");
        call.signal.throwIfAborted();
        const gone = await receipt(() => billing.deleteOwned(name, Object.freeze(ids)));
        if (
          !(await finishIssueVmAllocation(store, {
            ...claim(vmId, call),
            proof: { kind: "deleted", ...identity(gone) },
          }))
        )
          throw new Error("The provider did not prove removal of every billed resource.");
      },
    };
  }

  return { enabled, guard, reserve };
}
