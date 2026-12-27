import { exeDevCatalogue } from "./catalogue";
import { createExeDev, type ExeDevOptions } from "./client";
import {
  definePlugin,
  isVmProviderError,
  type PluginHost,
  PLUGIN_API_VERSION,
  type PluginSettingsDeclaration,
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
  checkSharingAllowed?(name: string): Promise<void>;
  verifyInbound?(name: string): Promise<void>;
  listVms(): Promise<readonly { status: string }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  execVm(name: string, command: string, options?: { timeoutMs?: number }): Promise<VmExecResult>;
};

export {
  createExeDev,
  DEFAULT_TIMEOUT_MS,
  EXE_DEV_ENDPOINT,
  EXE_DEV_EXEC_LIMIT_MS,
  type ExeDevFetch,
} from "./client";
export { isExeDevPoolName } from "./commands";
export type { ExeDev } from "./types";
export type ExeDevVmPlugin = ReturnType<typeof createExeDevVmPlugin>;

export const exeDevSettings = {
  schemaVersion: 2,
  scope: "installation",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: { exeDevImage: { type: "boolean" }, exeDevStandalone: { type: "boolean" } },
  },
  defaults: { exeDevImage: false, exeDevStandalone: false },
  secrets: [
    {
      id: "token",
      credentialKind: "api-token",
      label: "exe.dev API token",
      help: "Connect an exe.dev account for runner VMs.",
    },
  ],
  fields: [
    { id: "exeDevImage", label: "Use the Paws runner image" },
    { id: "exeDevStandalone", label: "Use standalone issue VMs" },
  ],
} as const satisfies PluginSettingsDeclaration;

export const exeDevVmDefinition = definePlugin({
  kind: "vm-provider",
  vm: {
    namePrefix: "paws-iv-",
    recheckWake: true,
    reuseSleeping: true,
    label: "exe.dev",
    member: true,
  },
  name: "exe-dev",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: exeDevSettings,
});

type ExeDevImageChoice = {
  runnerVersion: string | undefined;
  onFallback(error: unknown): void;
  beforeFallback(): void;
};

export function createExeDevPackage(
  { vm }: PluginHost,
  options: Pick<ExeDevOptions, "fetch"> = {},
) {
  if (!vm) throw new Error("The exe.dev plugin needs access to its key.");
  return createExeDevVmPlugin(
    createExeDev({ ...options, readToken: () => vm.readKey(), checkSharing: true }),
    (error) => isVmProviderError(error) && error.code === "missing",
  );
}

/* Why: Core runs exe.dev through steps that need more than the general VM interface. An installed copy without them is left out. */
export function isExeDevVmPlugin(plugin: VmProviderPlugin): plugin is ExeDevVmPlugin {
  const { adapter, checkKey, definition } = plugin as Partial<ExeDevVmPlugin>;
  const parts: unknown[] = [
    checkKey,
    ...(
      [
        "create",
        "status",
        "delete",
        "sleep",
        "wake",
        "exec",
        "inspect",
        "createIssueVm",
        "verifyInbound",
      ] as const
    ).map((name) => adapter?.[name]),
    ...(["install", "start"] as const).map((name) => adapter?.bootstrap?.[name]),
  ];
  return definition?.name === "exe-dev" && parts.every((part) => typeof part === "function");
}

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
    image: ExeDevImageChoice,
    reporter?: VmLifecycleReporter,
  ) {
    // Why: Once, before the first create. After it, a refusal would tell Paws that no VM exists.
    await client.checkSharingAllowed?.(name);
    const { vm, image: used } = await createWithImage(name, size, operationId, image, reporter);
    // Security: Before Paws puts the runner's token on the VM.
    await client.verifyInbound?.(name);
    return { vm, image: used };
  }

  async function createWithImage(
    name: string,
    size: Omit<VmCreateSpec, "runnerImage">,
    operationId: string,
    image: ExeDevImageChoice,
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
