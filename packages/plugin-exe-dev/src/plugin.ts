import { exeDevCatalogue } from "./catalogue";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmProviderPlugin,
  type VmCreateSpec,
  type VmExecResult,
  type VmLifecycleReporter,
  type VmRunnerBootstrap,
} from "../../../src/plugins/api";

type ExeDevTransport = {
  createVm(
    name: string,
    size: Omit<VmCreateSpec, "runnerImage">,
    request: { key: string; image?: string },
  ): Promise<ProviderVmRef>;
  getVm(name: string): Promise<{ state: Exclude<ProviderVmState, "missing">; status: string }>;
  verifyInbound?(name: string): Promise<void>;
  listVms(): Promise<readonly { status: string }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  execVm(name: string, command: string, options?: { timeoutMs?: number }): Promise<VmExecResult>;
};

export const exeDevVmSettings = {
  scope: "installation",
  restartRequired: false,
  fields: [
    { id: "exeDevImage", type: "boolean", label: "Use the Paws runner image" },
    { id: "exeDevStandalone", type: "boolean", label: "Use standalone issue VMs" },
  ],
} as const satisfies import("../../../src/plugins/api").VmSettingsDescription;

export const exeDevVmDefinition = definePlugin({
  kind: "vm-provider",
  vm: {
    namePrefix: "paws-iv-",
    recheckWake: true,
    reuseSleeping: true,
    label: "exe.dev",
    secret: {
      name: "exe-dev",
      label: "exe.dev API token",
      help: "Connect an exe.dev account for runner VMs.",
    },
    settings: exeDevVmSettings,
    member: true,
  },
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
    async create(name, { runnerImage, ...size }, operationId, reporter?: VmLifecycleReporter) {
      await reporter?.report({ stage: "allocating" });
      const vm = await client.createVm(name, size, {
        key: operationId,
        ...(runnerImage === undefined ? {} : { image: runnerImage }),
      });
      return { name: vm.name, id: vm.id };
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
      await client.pauseVm(name);
    },
    async wake(name, reporter?: VmLifecycleReporter) {
      await reporter?.report({ stage: "waking" });
      await client.resumeVm(name);
    },
    exec: (name, command, options?: { timeoutMs?: number }) =>
      client.execVm(name, command, options),
  } satisfies VmAdapter;

  async function createIssueVm(
    name: string,
    size: Omit<VmCreateSpec, "runnerImage">,
    operationId: string,
    image: {
      runnerVersion: string | undefined;
      onFallback(error: unknown): void;
      beforeFallback(): void;
    },
    reporter?: VmLifecycleReporter,
  ) {
    if (image.runnerVersion !== undefined) {
      const runnerImage = `ghcr.io/pmdroid/paws-runner-vm:${image.runnerVersion}`;
      try {
        const vm = await adapter.create(name, { ...size, runnerImage }, operationId, reporter);
        return { vm, image: "yes" as const };
      } catch (error) {
        image.onFallback(error);
      }
    }
    image.beforeFallback();
    return { vm: await adapter.create(name, size, operationId, reporter), image: "no" as const };
  }

  const bootstrap = {
    kind: "remote-exec",
    async install(context) {
      const check = async () => {
        if (context.now() >= context.deadlineAt)
          throw new Error(`${context.name}: runner install timed out`);
        await context.assertCurrent();
        if (context.now() >= context.deadlineAt)
          throw new Error(`${context.name}: runner install timed out`);
      };
      await check();
      await context.reporter?.report({ stage: "installing_runner" });
      await check();
      let status = await context.begin();
      while (status === "started" || status === "running") {
        await context.wait(Math.min(1_000, Math.max(0, context.deadlineAt - context.now())));
        await check();
        status = await context.inspect();
      }
      await check();
      if (status !== "succeeded") {
        await context.reporter?.report({ stage: "failed", code: "install_failed" });
        throw new Error(`${context.name}: runner install failed`);
      }
      await context.reporter?.report({ stage: "waiting_for_runner" });
    },
    async start<Runner>(runner: {
      stageToken(): Promise<void>;
      joinTailnet(): Promise<unknown>;
      enroll(): Promise<Runner>;
      start(): Promise<void>;
    }): Promise<Runner> {
      await runner.stageToken();
      await runner.joinTailnet();
      const enrolled = await runner.enroll();
      await runner.start();
      return enrolled;
    },
  } satisfies VmRunnerBootstrap & Record<"start", unknown>;

  const plugin = {
    async checkKey() {
      const vms = await client.listVms();
      const stopped = vms.filter((vm) => vm.status !== "running").length;
      return {
        state: "working" as const,
        inventory: `${vms.length} ${vms.length === 1 ? "VM" : "VMs"}, ${stopped} not running`,
      };
    },
    catalogue: exeDevCatalogue,
    runnerBootstrap: bootstrap,
    definition: exeDevVmDefinition,
    secret: exeDevVmDefinition.vm.secret,
    capabilities: { sleep: true, exec: true, snapshot: false } as const,
    adapter: {
      ...adapter,
      bootstrap,
      createIssueVm,
      inspect,
      listVms: () => client.listVms(),
      verifyInbound: client.verifyInbound?.bind(client),
    },
  };
  return plugin satisfies VmProviderPlugin;
}
