import type { IssueVmSettings } from "../config";
import { journal } from "../journal";
import type { VmLifecycleReporter, VmRunnerBootstrap } from "../plugins";
import {
  isProvisioningError,
  ProvisioningError,
  type ExeDevVmSize,
  type BootstrapClock,
  type ExeDev,
  type ExeDevBootstrap,
  type ProviderVm,
  type CreatedVm,
  type InstallStatus,
  type StartInstallResult,
} from "../provisioning";
import { createBudget, type CreateBudget } from "./budget";
import type { ProviderIssueVms } from "./driver";
import { issueVmAptCommand } from "./resources";
import { ISSUE_VM_SLEEP_CHECK } from "./sleep-check";

/** Packages install detached: one exe.dev exec ends after 30 s, and apt can take longer. */
const PACKAGES = "/tmp/paws-iv-packages";
const packagesStart = (apt: string) =>
  `rm -f ${PACKAGES}.exit; setsid nohup sh -c '${apt}; echo $? > ${PACKAGES}.tmp && mv ${PACKAGES}.tmp ${PACKAGES}.exit' > ${PACKAGES}.log 2>&1 < /dev/null &`;
const PACKAGES_POLL = `if [ -s ${PACKAGES}.exit ]; then echo "exited $(cat ${PACKAGES}.exit)"; tail -c 300 ${PACKAGES}.log; else echo running; fi`;

// Narrow host-side port: the driver receives the adapter at composition, without
// importing the plugin registry or changing the legacy provider path.
export type IssueExeDevVmAdapter = {
  bootstrap: Extract<VmRunnerBootstrap, { kind: "remote-exec" }>;
  create(
    name: string,
    spec: ExeDevVmSize & { runnerImage?: string },
    key: string,
    reporter?: VmLifecycleReporter,
  ): Promise<CreatedVm>;
  status(name: string): Promise<ProviderVm["state"] | "missing">;
  inspect(name: string): Promise<Pick<ProviderVm, "state" | "status"> | null>;
  exec(name: string, command: string, options: { timeoutMs: number }): ReturnType<ExeDev["execVm"]>;
  sleep(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  delete(name: string, reporter?: VmLifecycleReporter): ReturnType<ExeDev["deleteVm"]>;
};

export function createExeDevIssueVms({
  exeDev,
  adapter,
  loadBootstrap,
  loadSettings,
  remember,
  clock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
}: {
  exeDev: ExeDev;
  adapter?: IssueExeDevVmAdapter;
  loadBootstrap: () => Promise<ExeDevBootstrap>;
  loadSettings: () => Promise<Pick<IssueVmSettings, "exeDevImage" | "exeDevStandalone">>;
  remember: (name: string, id: string, imageFallback?: boolean) => void | Promise<void>;
  clock?: BootstrapClock;
}): ProviderIssueVms {
  const execVm = (name: string, command: string, options: { timeoutMs: number }) =>
    adapter ? adapter.exec(name, command, options) : exeDev.execVm(name, command, options);
  async function exec(name: string, command: string, timeoutMs: number, action: string) {
    const result = await execVm(name, command, { timeoutMs });
    if (result.exitCode !== 0)
      throw new Error(`${name}: ${action} failed: ${result.stderr.trim().slice(-300)}`);
  }

  async function installPackages(name: string, packages: string[], budget: CreateBudget) {
    await exec(
      name,
      packagesStart(issueVmAptCommand(packages)),
      budget.within(30_000),
      "starting package install",
    );
    const deadline = budget.until(900_000);
    for (;;) {
      await clock.sleep(2_000);
      budget.check("reading the package install");
      const polled = await execVm(name, PACKAGES_POLL, { timeoutMs: budget.within(30_000) });
      if (polled.exitCode !== 0)
        throw new Error(`${name}: reading the package install failed: ${polled.stderr.trim()}`);
      const [state = "", ...log] = polled.stdout.split("\n");
      if (state.trim() === "exited 0") return;
      if (state.startsWith("exited"))
        throw new Error(`${name}: installing packages failed: ${log.join("\n").trim()}`);
      if (clock.now() >= deadline) throw new Error(`${name}: installing packages timed out`);
    }
  }

  async function createVm(
    name: string,
    size: ExeDevVmSize,
    key: string,
    version: string | undefined,
    budget: CreateBudget,
    reporter?: VmLifecycleReporter,
  ) {
    const create = (runnerImage?: string) =>
      adapter
        ? adapter.create(name, { ...size, ...(runnerImage ? { runnerImage } : {}) }, key, reporter)
        : exeDev.createVm(name, size, runnerImage ? { image: runnerImage } : undefined);
    if (version !== undefined) {
      try {
        const vm = await create(`ghcr.io/pmdroid/paws-runner-vm:${version}`);
        return { vm, image: "yes" as const };
      } catch (error) {
        const reason = isProvisioningError(error) ? error.code : "unknown";
        journal(`issue_vm_image_fallback vm=${name} version=${version} reason=${reason}`);
      }
    }
    budget.check("creating the VM without a runner image");
    return { vm: await create(), image: "no" as const };
  }

  return {
    async create(input) {
      const bootstrap = await loadBootstrap();
      const { exeDevImage, exeDevStandalone } = await loadSettings();
      const version = exeDevImage ? bootstrap.runnerVersion : undefined;
      const size: ExeDevVmSize = exeDevStandalone
        ? { ...input.size, standalone: true }
        : input.size;
      const started = clock.now();
      const budget = createBudget(clock, input.name, input);
      budget.check("creating the VM");
      const { vm: created, image } = await createVm(
        input.name,
        size,
        input.key,
        version,
        budget,
        input.reporter,
      );
      budget.check("recording the created VM");
      await remember(input.name, created.id, version === undefined ? undefined : image === "no");
      if (input.packages?.length) {
        budget.check("installing packages");
        await input.reporter?.report({ stage: "installing_packages" });
        await input.recordPackages?.();
        await installPackages(input.name, input.packages, budget);
      }
      budget.check("installing the runner");
      const deadline = budget.until(900_000);
      if (adapter) {
        await adapter.bootstrap.install({
          name: input.name,
          reporter: input.reporter,
          deadlineAt: deadline,
          now: clock.now,
          wait: clock.sleep,
          async assertCurrent() {
            budget.check("installing the runner");
            await input.owned?.();
            budget.check("installing the runner");
          },
          begin: async () => {
            const token = await input.mintToken();
            await input.owned?.();
            budget.check("starting the runner installer");
            return bootstrap.startInstall(input.name, token);
          },
          inspect: () => bootstrap.installStatus(input.name),
        });
      } else {
        let status: InstallStatus | StartInstallResult = await bootstrap.startInstall(
          input.name,
          await input.mintToken(),
        );
        while (status === "started" || status === "running") {
          if (clock.now() >= deadline) throw new Error(`${input.name}: runner install timed out`);
          await clock.sleep(1_000);
          budget.check("reading the runner install");
          status = await bootstrap.installStatus(input.name);
        }
        if (status !== "succeeded") throw new Error(`${input.name}: runner install failed`);
      }
      budget.check("staging the enrollment token");
      await bootstrap.stageToken(input.name, await input.mintToken());
      budget.check("joining the tailnet");
      await bootstrap.joinTailnet(input.name);
      budget.check("enrolling the runner");
      await input.owned?.();
      const runner = await bootstrap.enroll(input.name);
      budget.check("starting the runner");
      await input.owned?.();
      await bootstrap.startRunner(input.name, "issue-vm");
      journal(`issue_vm_created vm=${input.name} image=${image} ms=${clock.now() - started}`);
      return runner;
    },
    async sleep(name, reporter) {
      const state = adapter ? await adapter.status(name) : (await exeDev.getVm(name)).state;
      if (state === "missing") throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
      if (state === "paused" || state === "stopped") return;
      await exec(name, ISSUE_VM_SLEEP_CHECK, 60_000, "checking runner sign-in before pause");
      await (adapter ? adapter.sleep(name, reporter) : exeDev.pauseVm(name));
    },
    wake: (name, reporter) => (adapter ? adapter.wake(name, reporter) : exeDev.resumeVm(name)),
    remove: (name, reporter) => (adapter ? adapter.delete(name, reporter) : exeDev.deleteVm(name)),
  };
}
