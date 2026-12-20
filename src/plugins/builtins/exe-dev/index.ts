import {
  definePlugin,
  PLUGIN_API_VERSION,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmCreateSpec,
  type VmExecResult,
} from "../../api";

/** The existing exe.dev client fits this narrow port. Bootstrap and database ownership stay outside. */
type ExeDevTransport = {
  createVm(
    name: string,
    size: Omit<VmCreateSpec, "runnerImage">,
    request: { key: string; image?: string },
  ): Promise<ProviderVmRef>;
  getVm(name: string): Promise<{ state: Exclude<ProviderVmState, "missing">; status: string }>;
  listVms(): Promise<readonly { status: string }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  execVm(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
};

export const exeDevVmDefinition = definePlugin({
  kind: "vm-provider",
  name: "exe-dev",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: {
    type: "object",
    properties: {
      exe_dev_image: { type: "boolean", default: false, title: "Runner image" },
      exe_dev_standalone: { type: "boolean", default: false, title: "Standalone VMs" },
    },
    additionalProperties: false,
  },
});

export function createExeDevVmPlugin(
  client: ExeDevTransport,
  isMissing: (error: unknown) => boolean,
) {
  async function inspect(name: string) {
    try {
      return await client.getVm(name);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  const adapter = {
    async create(name, { runnerImage, ...size }, operationId) {
      const vm = await client.createVm(name, size, {
        key: operationId,
        ...(runnerImage === undefined ? {} : { image: runnerImage }),
      });
      return { name: vm.name, id: vm.id };
    },
    async status(name) {
      return (await inspect(name))?.state ?? "missing";
    },
    delete: (name) => client.deleteVm(name),
    sleep: (name) => client.pauseVm(name),
    wake: (name) => client.resumeVm(name),
    exec: (name, command, options) => client.execVm(name, command, options),
  } satisfies VmAdapter;

  return {
    definition: exeDevVmDefinition,
    secret: { name: "exe-dev", label: "exe.dev API token" } as const,
    capabilities: { sleep: true, exec: true, snapshot: false } as const,
    adapter: { ...adapter, inspect, listVms: () => client.listVms() },
  };
}
