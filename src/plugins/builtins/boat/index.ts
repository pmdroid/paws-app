import {
  definePlugin,
  PLUGIN_API_VERSION,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmCreateSpec,
  type VmExecResult,
} from "../../api";

type BoatCreateSpec = VmCreateSpec & { snapshot?: string };
type BoatState = Exclude<ProviderVmState, "missing">;
type BoatTransport = {
  createVm(
    name: string,
    size?: Pick<VmCreateSpec, "cpu" | "memoryGb" | "diskGb">,
    request?: { key: string; from?: string },
  ): Promise<ProviderVmRef>;
  getVm(name: string): Promise<{ name: string; state: BoatState; status: string }>;
  listVms(): Promise<{ id: string; state: BoatState }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  stopVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  closeInbound(name: string): Promise<void>;
  verifyInboundPolicy(name: string, requireEnforced: boolean): Promise<void>;
  execVm(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
};

export const boatVmDefinition = definePlugin({
  kind: "vm-provider",
  name: "boat",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: {
    type: "object",
    properties: {
      snapshot: { type: "string", title: "boat snapshot", minLength: 1, maxLength: 68 },
    },
    additionalProperties: false,
  },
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
    create(name: string, { cpu, memoryGb, diskGb, snapshot }: BoatCreateSpec, operationId: string) {
      // An unspecified size lets a snapshot supply the size instead of forcing the default.
      const size =
        cpu !== undefined || memoryGb !== undefined || diskGb !== undefined
          ? { cpu, memoryGb, diskGb }
          : undefined;
      return client.createVm(name, size, {
        key: operationId,
        ...(snapshot === undefined ? {} : { from: snapshot }),
      });
    },
    async status(name) {
      return (await inspect(name))?.state ?? "missing";
    },
    delete: (name) => client.deleteVm(name),
    sleep: (name) => client.stopVm(name),
    async wake(name) {
      await client.verifyInboundPolicy(name, false);
      await client.resumeVm(name);
      await client.verifyInboundPolicy(name, true);
    },
    exec: (name, command, options) => client.execVm(name, command, options),
    async closeInbound(name: string) {
      await client.closeInbound(name);
      await client.verifyInboundPolicy(name, true);
    },
  } satisfies VmAdapter & { closeInbound(name: string): Promise<void> };

  return {
    definition: boatVmDefinition,
    secret: { name: "boat", label: "boat API key" } as const,
    capabilities: {
      sleep: true,
      exec: true,
      snapshot: true,
      closeInbound: true,
      inbound: "provider-only",
    } as const,
    adapter: {
      ...adapter,
      inspect,
      listVms: () => client.listVms(),
      verifyInbound: (name: string) => client.verifyInboundPolicy(name, true),
    },
  };
}
