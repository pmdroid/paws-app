import type { VmCreateSpec, VmLifecycleReporter, VmProviderPlugin } from "./api";
import { contractChecks, type IssueProviderContractCheck } from "./issue-provider-contract";
import { settingNames, vmKeyOf } from "./settings";

export type VmContractPlugin = Omit<VmProviderPlugin, "catalogue">;
/* Security: What a provider author supplies to run the contract with no Paws server and no real VM: the plugin against a fake provider, and a name that doesn't exist there yet. */
export type VmProviderContractFixture = {
  plugin: VmContractPlugin;
  name: string;
  spec?: VmCreateSpec;
  quotaStatus?: 402 | 403;
  remember?(id: string): void;
};
/* Invariant: Each call starts from an empty fake provider. With a failure, its next create is refused that way. */
export type VmProviderContract = (
  failure?: "unauthorized" | "quota",
) => VmProviderContractFixture | Promise<VmProviderContractFixture>;

export function vmCapabilityProblem(plugin: VmContractPlugin): string | null {
  const { definition, capabilities, adapter, runnerBootstrap } = plugin;
  const required: (keyof typeof adapter)[] = [
    "create",
    "status",
    "delete",
    "verifyNetwork",
    ...(capabilities.sleep ? (["sleep", "wake"] as const) : []),
    ...(capabilities.exec || runnerBootstrap?.kind === "remote-exec" ? (["exec"] as const) : []),
  ];
  const missing = required.find((method) => typeof adapter[method] !== "function");
  if (missing) return `${definition.name} lacks ${missing}() for its declared capabilities`;
  if (capabilities.snapshot) {
    const methods = [
      "saveSnapshot",
      "snapshotState",
      "listSnapshots",
      "deleteSnapshot",
      "isPlanRefusal",
    ] as const;
    for (const method of methods)
      if (typeof plugin.snapshots?.[method] !== "function")
        return `${definition.name} lacks snapshots.${method}() for its declared capabilities`;
    if (runnerBootstrap?.kind !== "remote-exec")
      return `${definition.name} needs remote installation to prepare snapshots`;
  }
  if (capabilities.snapshot && !settingNames(definition.settings).includes("snapshot"))
    return `${definition.name} has no snapshot setting for its declared capabilities`;
  return null;
}

async function expectState(plugin: VmContractPlugin, name: string, wanted: readonly string[]) {
  const state = await plugin.adapter.status(name);
  if (!wanted.includes(state)) throw new Error(`status is ${state}, not ${wanted.join(" or ")}`);
}

async function refusal(work: Promise<unknown>): Promise<{ status?: unknown; code?: unknown }> {
  try {
    await work;
  } catch (error) {
    return error as { status?: unknown; code?: unknown };
  }
  throw new Error("it was not refused");
}

export async function runVmProviderContract(
  fixture: VmProviderContract,
): Promise<IssueProviderContractCheck[]> {
  const { checks, check } = contractChecks();

  await check("it has the methods its capabilities promise", async () => {
    const { plugin } = await fixture();
    if (!vmKeyOf(plugin.definition)?.label.trim()) return "the key has no label";
    return vmCapabilityProblem(plugin);
  });

  await check("a VM is created, sleeps, wakes and is deleted once", async () => {
    const { plugin, name, spec = {}, remember } = await fixture();
    const { adapter } = plugin;
    const stages: string[] = [];
    const reporter: VmLifecycleReporter = {
      async report(event) {
        stages.push(event.stage);
      },
    };
    await expectState(plugin, name, ["missing"]);
    const ref = await adapter.create(name, spec, "stable-create", reporter);
    if (ref.name !== name) return `create returned the name ${ref.name}`;
    remember?.(ref.id);
    await expectState(plugin, name, ["running"]);
    if (plugin.capabilities.sleep) {
      await adapter.sleep!(name, reporter);
      await expectState(plugin, name, ["paused", "stopped"]);
      await adapter.wake!(name, reporter);
      await expectState(plugin, name, ["running"]);
    }
    if ((await adapter.delete(name, reporter)) !== "deleted") return "the VM was not deleted";
    await expectState(plugin, name, ["missing"]);
    if ((await adapter.delete(name)) !== "missing") return "a second delete found the VM again";
    const claimed = stages.find((stage) => ["ready", "asleep", "removed"].includes(stage));
    return claimed ? `it reported ${claimed}, which only Paws decides` : null;
  });

  await check("its network check confirms that inbound traffic is closed", async () => {
    const { plugin, name, spec = {}, remember } = await fixture();
    const ref = await plugin.adapter.create(name, spec, "stable-create");
    remember?.(ref.id);
    const network: { inbound?: unknown; outbound?: unknown } | null =
      await plugin.adapter.verifyNetwork(name);
    if (network?.inbound !== "closed") return `it reported inbound ${String(network?.inbound)}`;
    return network.outbound === "open" || network.outbound === "internet"
      ? null
      : `it reported outbound ${String(network.outbound)}`;
  });

  await check("the runner setup finishes, and stops at its deadline", async () => {
    const { plugin, name, spec = {}, remember } = await fixture();
    const boot = plugin.runnerBootstrap;
    if (!boot) return null;
    if (boot.kind === "first-boot") {
      if (!boot.plan().startPoweredOff) return "the VM must start powered off";
      return /^(#!|#cloud-config)/.test(spec.startupData ?? "") ? null : "it has no startup data";
    }
    const ref = await plugin.adapter.create(name, spec, "stable-create");
    remember?.(ref.id);
    const context = {
      name,
      deadlineAt: 10,
      now: () => 0,
      async wait() {
        throw new Error("it waited after a finished install");
      },
      async assertCurrent() {},
      begin: async () => "succeeded" as const,
      inspect: async () => "succeeded" as const,
    };
    await boot.install(context);
    await refusal(boot.install({ ...context, deadlineAt: 0 }));
    return null;
  });

  await check("a VM is found by its name after a lost create reply", async () => {
    const { plugin, name, spec = {}, remember } = await fixture();
    const ref = await plugin.adapter.create(name, spec, "stable-create");
    remember?.(ref.id);
    await expectState(plugin, name, ["running"]);
    return null;
  });

  for (const failure of ["unauthorized", "quota"] as const)
    await check(`a create refused for ${failure} says so and leaves no VM`, async () => {
      const { plugin, name, spec = {}, quotaStatus = 402 } = await fixture(failure);
      const { status, code } = await refusal(plugin.adapter.create(name, spec, "stable-create"));
      const wanted = failure === "unauthorized" ? 401 : quotaStatus;
      if (status !== wanted || (failure === "unauthorized" && code !== "unauthorized"))
        return `it failed with status ${String(status)} and code ${String(code)}`;
      await expectState(plugin, name, ["missing"]);
      return null;
    });
  return checks;
}
