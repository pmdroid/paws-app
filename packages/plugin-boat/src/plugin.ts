import { boatCatalogue } from "./catalogue";
import { createBoat, type BoatOptions } from "./client";
import {
  definePlugin,
  isVmProviderError,
  type PluginHost,
  type PluginSettingsDeclaration,
  PLUGIN_API_VERSION,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmProviderPlugin,
  type VmSnapshots,
  type VmCreateSpec,
  type VmExecResult,
  type VmLifecycleReporter,
  type VmRemoteInstall,
  type VmRunnerBootstrap,
} from "../../../src/plugins/api";

type BoatState = Exclude<ProviderVmState, "missing">;
export type BoatTransport = Omit<VmSnapshots, "isPlanRefusal"> & {
  createVm(
    name: string,
    size?: Pick<VmCreateSpec, "cpu" | "memoryGb" | "diskGb">,
    request?: { key: string; from?: string; ttlSeconds?: number },
  ): Promise<ProviderVmRef>;
  getVm(name: string): Promise<{ name: string; state: BoatState; status: string }>;
  listVms(): Promise<{ id: string; state: BoatState }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  stopVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  closeInbound(name: string): Promise<void>;
  verifyInboundPolicy(name: string, requireEnforced: boolean): Promise<void>;
  execVm(name: string, command: string, options?: { timeoutMs?: number }): Promise<VmExecResult>;
};

export { BOAT_ENDPOINT, createBoat, hasBoatCode } from "./client";
export type { BoatOptions };
export type BoatVmPlugin = ReturnType<typeof createBoatVmPlugin>;

export const BOAT_PREPARE_COMMAND = [
  "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; }",
  "sudo chown root:root /opt",
  "sudo systemctl --global mask wireplumber.service pipewire.service pipewire.socket pipewire-pulse.service pipewire-pulse.socket",
  "{ sudo pkill -x wireplumber; sudo pkill -x pipewire-pulse; sudo pkill -x pipewire; true; }",
  "printf '%s\\n' 'vm.overcommit_memory = 1' | sudo tee /etc/sysctl.d/90-paws-overcommit.conf >/dev/null",
  "sudo chmod 0644 /etc/sysctl.d/90-paws-overcommit.conf",
  "sudo sysctl -q -p /etc/sysctl.d/90-paws-overcommit.conf",
  "if getent passwd paws-agent >/dev/null; then sudo mkdir -p /var/lib/paws-agent/.local/share && sudo chown paws-agent:paws-agent /var/lib/paws-agent/.local /var/lib/paws-agent/.local/share && sudo chmod 2770 /var/lib/paws-agent/.local /var/lib/paws-agent/.local/share; fi",
].join(" && ");

export type BoatVmBootstrap = Omit<
  Extract<VmRunnerBootstrap, { kind: "remote-exec" }>,
  "install"
> & {
  install(context: VmRemoteInstall & { failureMessage?(): Promise<string> }): Promise<void>;
  prepare(name: string, timeoutMs: number): Promise<void>;
  launch<T>(name: string, enroll: () => Promise<T>, start: () => Promise<void>): Promise<T>;
  withBootstrapFirewall<T>(name: string, action: () => Promise<T>): Promise<T>;
};

export const boatSettings = {
  schemaVersion: 2,
  scope: "workspace",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      snapshot: {
        type: "string",
        maxLength: 68,
        pattern: "^(?:bsh_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$",
      },
      prepareSnapshot: { type: "boolean" },
    },
  },
  defaults: { prepareSnapshot: true },
  secrets: [
    {
      id: "token",
      credentialKind: "api-token",
      label: "Boat API token",
      help: "Connect a Boat workspace for runner VMs.",
    },
  ],
  fields: [
    {
      id: "snapshot",
      label: "Issue VM snapshot",
      help: "Leave blank to use the snapshot Paws prepares, or the default image without one.",
    },
    {
      id: "prepareSnapshot",
      label: "Prepare a snapshot for each Paws version, so new VMs start faster",
      scope: "installation",
    },
  ],
} as const satisfies PluginSettingsDeclaration;

export const boatVmDefinition = definePlugin({
  kind: "vm-provider",
  vm: {
    namePrefix: "paws-",
    recheckWake: true,
    reuseSleeping: true,
    label: "Boat",
    member: true,
  },
  name: "boat",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: boatSettings,
});

export function createBoatVmPlugin(client: BoatTransport, isMissing: (error: unknown) => boolean) {
  async function inspect(name: string) {
    try {
      return await client.getVm(name);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  const adapter = {
    async create(
      name: string,
      { cpu, memoryGb, diskGb, snapshot, ttlSeconds }: VmCreateSpec,
      operationId: string,
      reporter?: VmLifecycleReporter,
    ) {
      await reporter?.report({ stage: "allocating" });
      const size =
        cpu !== undefined || memoryGb !== undefined || diskGb !== undefined
          ? { cpu, memoryGb, diskGb }
          : undefined;
      return client.createVm(name, size, {
        key: operationId,
        ...(snapshot === undefined ? {} : { from: snapshot }),
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      });
    },
    async status(name) {
      return (await inspect(name))?.state ?? "missing";
    },
    async delete(name, reporter?: VmLifecycleReporter) {
      await reporter?.report({ stage: "removing" });
      return client.deleteVm(name);
    },
    async sleep(name, reporter?: VmLifecycleReporter) {
      await reporter?.report({ stage: "sleeping" });
      await client.stopVm(name);
    },
    async wake(name) {
      await client.verifyInboundPolicy(name, false);
      await client.resumeVm(name);
      await client.verifyInboundPolicy(name, true);
    },
    exec: (name, command, options?: { timeoutMs?: number }) =>
      client.execVm(name, command, options),
    async closeInbound(name: string) {
      await client.closeInbound(name);
      await client.verifyInboundPolicy(name, true);
    },
  } satisfies VmAdapter & { closeInbound(name: string): Promise<void> };

  async function withBootstrapFirewall<T>(name: string, action: () => Promise<T>): Promise<T> {
    await client.verifyInboundPolicy(name, true);
    return action();
  }

  const bootstrap = {
    kind: "remote-exec",
    withBootstrapFirewall,
    async launch<T>(name: string, enroll: () => Promise<T>, start: () => Promise<void>) {
      const identity = await withBootstrapFirewall(name, enroll);
      await withBootstrapFirewall(name, start);
      await adapter.closeInbound(name);
      return identity;
    },
    async prepare(name, timeoutMs) {
      await client.verifyInboundPolicy(name, true);
      const result = await client.execVm(name, BOAT_PREPARE_COMMAND, { timeoutMs });
      if (result.exitCode !== 0) throw new Error(`Preparing ${name} for the runner failed.`);
    },
    async install(context) {
      const assertCurrent = async () => {
        await context.assertCurrent();
        if (context.now() >= context.deadlineAt) {
          await context.reporter?.report({ stage: "failed", code: "timed_out" });
          throw new Error(`The runner install on ${context.name} did not finish.`);
        }
      };
      await assertCurrent();
      try {
        await client.verifyInboundPolicy(context.name, true);
      } catch (error) {
        await context.reporter?.report({ stage: "failed", code: "network_policy" });
        throw error;
      }
      await assertCurrent();
      await context.reporter?.report({ stage: "installing_runner" });
      await assertCurrent();
      let status = await context.begin();
      while (status === "started" || status === "running") {
        await assertCurrent();
        await context.wait(Math.min(1_000, context.deadlineAt - context.now()));
        await assertCurrent();
        status = await context.inspect();
      }
      await assertCurrent();
      if (status !== "succeeded") {
        await context.reporter?.report({ stage: "failed", code: "install_failed" });
        throw new Error(
          (await context.failureMessage?.()) ?? `The runner install on ${context.name} failed.`,
        );
      }
      await context.reporter?.report({ stage: "waiting_for_runner" });
    },
  } satisfies BoatVmBootstrap;

  const plugin = {
    async checkKey() {
      const vms = await client.listVms();
      const stopped = vms.filter((vm) => vm.state !== "running").length;
      return {
        state: "working" as const,
        inventory: `${vms.length} ${vms.length === 1 ? "sandbox" : "sandboxes"}, ${stopped} not running`,
      };
    },
    snapshots: {
      saveSnapshot: (vm, name) => client.saveSnapshot(vm, name),
      snapshotState: (name) => client.snapshotState(name),
      listSnapshots: (prefix) => client.listSnapshots(prefix),
      deleteSnapshot: (name) => client.deleteSnapshot(name),
      isPlanRefusal(error) {
        const detail = (error as { detail?: unknown } | null)?.detail;
        return typeof detail === "string" && detail.split(":")[0] === "plan_required";
      },
    } satisfies VmSnapshots,
    catalogue: boatCatalogue,
    runnerBootstrap: bootstrap,
    definition: boatVmDefinition,
    capabilities: {
      sleep: true,
      exec: true,
      snapshot: true,
      closeInbound: true,
      inbound: "provider-only",
    } as const,
    adapter: {
      ...adapter,
      createRunnerVm(
        name: string,
        size?: VmCreateSpec,
        request?: { key: string; from?: string | null; ttlSeconds?: number },
      ) {
        const snapshot = request?.from;
        const ttlSeconds = request?.ttlSeconds;
        return adapter.create(
          name,
          {
            ...size,
            ...(snapshot ? { snapshot } : {}),
            ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
          },
          request?.key ?? name,
        );
      },
      bootstrap,
      inspect,
      listVms: () => client.listVms(),
      verifyInbound: (name: string) => client.verifyInboundPolicy(name, true),
    },
  };
  return plugin satisfies VmProviderPlugin;
}

export function createBoatPackage(
  { vm }: PluginHost,
  options: { fetch?: BoatOptions["fetch"] } = {},
) {
  if (!vm) throw new Error("The Boat plugin needs access to its key and VMs.");
  return createBoatVmPlugin(
    createBoat({ ...options, readToken: () => vm.readKey(), lookup: (name) => vm.vmId(name) }),
    (error) => isVmProviderError(error) && error.code === "missing",
  );
}

/* Why: Core runs Boat through steps that need more than the general VM interface. An installed copy without them is left out. */
export function isBoatVmPlugin(plugin: VmProviderPlugin): plugin is BoatVmPlugin {
  const { adapter, checkKey, snapshots, definition } = plugin as Partial<BoatVmPlugin>;
  const parts: unknown[] = [
    checkKey,
    snapshots?.saveSnapshot,
    ...(
      ["create", "status", "delete", "sleep", "wake", "exec", "inspect", "createRunnerVm"] as const
    ).map((name) => adapter?.[name]),
    adapter?.closeInbound,
    adapter?.verifyInbound,
    ...(["prepare", "install", "launch", "withBootstrapFirewall"] as const).map(
      (name) => adapter?.bootstrap?.[name],
    ),
  ];
  return definition?.name === "boat" && parts.every((part) => typeof part === "function");
}
