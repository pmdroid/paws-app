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
  getVm(name: string): Promise<{ state: Exclude<ProviderVmState, "missing"> }>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  execVm(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
};

const definition = definePlugin({
  kind: "vm-provider",
  name: "exe-dev",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: { type: "object", additionalProperties: false },
});

export function createExeDevVmPlugin(
  client: ExeDevTransport,
  isMissing: (error: unknown) => boolean,
) {
  const adapter = {
    async create(name, { runnerImage, ...size }, operationId) {
      const vm = await client.createVm(name, size, {
        key: operationId,
        ...(runnerImage === undefined ? {} : { image: runnerImage }),
      });
      return { name: vm.name, id: vm.id };
    },
    async status(name) {
      try {
        return (await client.getVm(name)).state;
      } catch (error) {
        if (isMissing(error)) return "missing";
        throw error;
      }
    },
    delete: (name) => client.deleteVm(name),
    sleep: (name) => client.pauseVm(name),
    wake: (name) => client.resumeVm(name),
    exec: (name, command, options) => client.execVm(name, command, options),
  } satisfies VmAdapter;

  return {
    definition,
    capabilities: { sleep: true, exec: true, snapshot: false } as const,
    adapter,
  };
}
