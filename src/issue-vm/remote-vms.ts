import { journal } from "../journal";
import type { VmLifecycleReporter, VmProviderPlugin, VmRunnerBootstrap } from "../plugins";
import {
  isProvisioningError,
  enableIssueSwap,
  ProvisioningError,
  type RequestedVmSize,
  type BootstrapClock,
  type VmExecResult,
  type VmProvider,
  type RunnerBootstrap,
  type ProviderVm,
  type CreatedVm,
} from "../provisioning";
import { createBudget, type CreateBudget } from "./budget";
import type { ProviderIssueVms } from "./driver";
import { issueVmAptCommand } from "./resources";
import { ISSUE_VM_SLEEP_CHECK } from "./sleep-check";
import { verifyVmNetwork } from "./network";

const PACKAGES = "/tmp/paws-iv-packages";
const packagesStart = (apt: string) =>
  `rm -f ${PACKAGES}.exit; setsid nohup sh -c '${apt}; echo $? > ${PACKAGES}.tmp && mv ${PACKAGES}.tmp ${PACKAGES}.exit' > ${PACKAGES}.log 2>&1 < /dev/null &`;
const PACKAGES_POLL = `if [ -s ${PACKAGES}.exit ]; then echo "exited $(cat ${PACKAGES}.exit)"; tail -c 300 ${PACKAGES}.log; else echo running; fi`;

export type RemoteVmAdapter = {
  bootstrap: Extract<VmRunnerBootstrap, { kind: "remote-exec" }> & {
    start<Runner>(runner: {
      stageToken(): Promise<void>;
      // Invariant: Published VM packages call this name, so it stays although the network is now any network.
      joinTailnet(): Promise<unknown>;
      enroll(): Promise<Runner>;
      start(): Promise<void>;
    }): Promise<Runner>;
  };
  createIssueVm(
    name: string,
    size: RequestedVmSize,
    key: string,
    image: {
      runnerVersion: string | undefined;
      onFallback(error: unknown): void;
      beforeCreate(): void;
      beforeFallback(): void;
    },
    reporter?: VmLifecycleReporter,
    call?: import("./lifecycle").IssueVmCall,
  ): Promise<{
    vm: CreatedVm;
    image: "yes" | "no";
    checkImage?(bootstrap: RunnerBootstrap): Promise<void>;
  }>;
  verifyNetwork(name: string): ReturnType<VmProviderPlugin["adapter"]["verifyNetwork"]>;
  status(name: string): Promise<ProviderVm["state"] | "missing">;
  inspect(name: string): Promise<Pick<ProviderVm, "state" | "status"> | null>;
  exec(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
  sleep(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  delete(name: string, reporter?: VmLifecycleReporter): ReturnType<VmProvider["deleteVm"]>;
};

export function createRemoteIssueVms({
  adapter,
  loadBootstrap,
  loadSettings,
  remember,
  clock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
}: {
  adapter: RemoteVmAdapter;
  loadBootstrap: () => Promise<RunnerBootstrap>;
  loadSettings: () => Promise<{ runnerImage: boolean; standalone: boolean }>;
  remember: (name: string, id: string, imageFallback?: boolean) => void | Promise<void>;
  clock?: BootstrapClock;
}): ProviderIssueVms {
  const execVm = (name: string, command: string, options: { timeoutMs: number }) =>
    adapter.exec(name, command, options);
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

  return {
    async create(input) {
      const bootstrap = await loadBootstrap();
      const { runnerImage, standalone } = await loadSettings();
      const version = runnerImage ? bootstrap.runnerVersion : undefined;
      const size: RequestedVmSize = standalone ? { ...input.size, standalone: true } : input.size;
      const started = clock.now();
      const budget = createBudget(clock, input.name, input);
      budget.check("creating the VM");
      const {
        vm: created,
        image,
        checkImage,
      } = await adapter.createIssueVm(
        input.name,
        size,
        input.key,
        {
          runnerVersion: version,
          onFallback(error) {
            const reason = isProvisioningError(error) ? error.code : "unknown";
            journal(`issue_vm_image_fallback vm=${input.name} version=${version} reason=${reason}`);
          },
          beforeCreate: () => budget.check("creating the VM"),
          beforeFallback: () => budget.check("creating the VM without a runner image"),
        },
        input.reporter,
        input.call,
      );
      await input.owned?.();
      budget.check("recording the created VM");
      await remember(input.name, created.id, version === undefined ? undefined : image === "no");
      await input.reporter?.report({ stage: "securing_network" });
      await input.owned?.();
      budget.check("checking the VM's firewall");
      await verifyVmNetwork(adapter, input.name);
      if (adapter.bootstrap.prepare) {
        await input.owned?.();
        budget.check("preparing the VM");
        await adapter.bootstrap.prepare(input.name, budget.within(60_000));
      }
      if (checkImage) {
        budget.check("checking the prepared snapshot");
        await checkImage(bootstrap);
      }
      if (input.packages?.length) {
        budget.check("installing packages");
        await input.reporter?.report({ stage: "installing_packages" });
        await input.recordPackages?.();
        await installPackages(input.name, input.packages, budget);
      }
      budget.check("installing the runner");
      const deadline = budget.until(900_000);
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
      const runner = await adapter.bootstrap.start({
        async stageToken() {
          budget.check("staging the enrollment token");
          await bootstrap.stageToken(input.name, await input.mintToken());
        },
        joinTailnet() {
          budget.check("checking the network");
          return bootstrap.joinNetwork(input.name);
        },
        async enroll() {
          budget.check("enrolling the runner");
          await input.owned?.();
          return bootstrap.enroll(input.name);
        },
        async start() {
          budget.check("starting the runner");
          await input.owned?.();
          await bootstrap.startRunner(input.name, "issue-vm", input.agentsSha256);
        },
      });
      journal(`issue_vm_created vm=${input.name} image=${image} ms=${clock.now() - started}`);
      return runner;
    },
    async sleep(name, reporter) {
      const state = await adapter.status(name);
      if (state === "missing") throw new ProvisioningError("getVm", "missing", `No VM ${name}`);
      if (state === "paused" || state === "stopped") return;
      await exec(name, ISSUE_VM_SLEEP_CHECK, 60_000, "checking runner sign-in before pause");
      await adapter.sleep(name, reporter);
    },
    async wake(name, reporter) {
      await adapter.wake(name, reporter);
      await enableIssueSwap(name, (command) => adapter.exec(name, command, { timeoutMs: 10000 }));
    },
    remove: (name, reporter) => adapter.delete(name, reporter),
  };
}
