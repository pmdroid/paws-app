import { z } from "zod";
import { exeDevCatalogue } from "./catalogue";
import { createExeDev, type ExeDevOptions } from "./client";
import {
  definePlugin,
  isVmProviderError,
  type PluginHost,
  PLUGIN_API_VERSION,
  pluginSettings,
  type ProviderVmRef,
  type ProviderVmState,
  type VmAdapter,
  type VmProviderPlugin,
  type VmCreateSpec,
  type VmExecResult,
  type VmLifecycleReporter,
  type VmNetwork,
  VmProviderError,
  type VmRunnerBootstrap,
  type VmWords,
} from "../../../src/plugins/api";

type ExeDevTransport = {
  createVm(
    name: string,
    size: Omit<VmCreateSpec, "runnerImage">,
    request: { key: string; image?: string },
  ): Promise<ProviderVmRef>;
  getVm(name: string): Promise<{ state: Exclude<ProviderVmState, "missing">; status: string }>;
  checkSharingAllowed?(name: string, operation?: "createVm" | "resumeVm"): Promise<void>;
  verifyInbound?(name: string): Promise<void>;
  listVms(): Promise<readonly { status: string }[]>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  execVm(name: string, command: string, options?: { timeoutMs?: number }): Promise<VmExecResult>;
};

export { createExeDev } from "./client";

// Why: exe.dev offers no outbound setting, and its web proxy lets nobody in until a VM is shared.
const EXE_DEV_NETWORK: VmNetwork = { inbound: "closed", outbound: "open" };

const values = z.strictObject({
  exeDevImage: z.boolean().default(false).meta({ title: "Use the Paws runner image" }),
  exeDevStandalone: z.boolean().default(false).meta({ title: "Use standalone issue VMs" }),
});
const secrets = z.strictObject({
  token: z.string().meta({
    title: "exe.dev API token",
    description: "Connect an exe.dev account for runner VMs.",
    credentialKind: "api-token",
  }),
});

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
  implementationVersion: "0.3.0",
  needs: [],
  hosts: ["exe.dev"],
  settings: pluginSettings({
    schemaVersion: 2,
    scope: "installation",
    values,
    secrets,
    links: [{ label: "Open exe.dev", url: "https://exe.dev" }],
  }),
});

const exeDevVmWords: VmWords = {
  stages: {
    allocating: "exe.dev makes the VM",
    securing_network: "exe.dev closes the VM to the internet",
    installing_packages: "exe.dev installs the packages of the repository",
    installing_runner: "exe.dev installs what the agent needs",
    waiting_for_runner: "The VM at exe.dev connects to Paws",
    sleeping: "exe.dev puts the VM to sleep",
    waking: "exe.dev wakes the VM",
    removing: "exe.dev deletes the VM",
  },
  failures: {
    install_failed: { line: "exe.dev could not install what the agent needs" },
    timed_out: { line: "The VM at exe.dev was not ready in time" },
  },
};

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
      await client.checkSharingAllowed?.(name, "resumeVm");
      await client.resumeVm(name);
    },
    exec: (name, command, options?: { timeoutMs?: number }) =>
      client.execVm(name, command, options),
    async verifyNetwork(name: string) {
      // Security: The package's client asks exe.dev whether a share link or a public setting opened the VM. A client that can't ask relies on exe.dev's private default.
      await client.verifyInbound?.(name);
      return EXE_DEV_NETWORK;
    },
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
    return createWithImage(name, size, operationId, image, reporter);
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
      const inTime = () => {
        if (context.now() >= context.deadlineAt)
          throw new VmProviderError(
            "execVm",
            "timeout",
            `${context.name}: runner install timed out`,
          );
      };
      const check = async () => {
        inTime();
        await context.assertCurrent();
        inTime();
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
    words: exeDevVmWords,
    adapter: {
      ...adapter,
      bootstrap,
      createIssueVm,
      imageOptions: (saved: Readonly<Record<string, unknown>>) => ({
        runnerImage: saved.exeDevImage === true,
        standalone: saved.exeDevStandalone === true,
      }),
      inspect,
      listVms: () => client.listVms(),
    },
  };
  return plugin satisfies VmProviderPlugin;
}
