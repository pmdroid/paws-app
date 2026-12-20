import { createHash } from "node:crypto";
import {
  isProvisioningError,
  type BoatProvider,
  type BootstrapClock,
  type EnrolledRunner,
  type ExeDevBootstrap,
  type ExeDevTokenReader,
  type ExeDevVmSize,
  type VmState,
} from "../provisioning";
import type { BoatVmBootstrap, VmLifecycleReporter } from "../plugins";
import { ISSUE_VM_SLEEP_CHECK } from "./sleep-check";
import { createBudget, type CreateBudget } from "./budget";
import {
  createProviderIssueVmDriver,
  installFailureMessage,
  type IssueVmDriverOptions,
} from "./driver";
import { issueVmAptCommand } from "./resources";
import type { StartQueue } from "./start-queue";

export class BoatIssueVmError extends Error {
  readonly code: "retention" | "lost" | "timeout" | "failed";

  constructor(code: BoatIssueVmError["code"], message: string) {
    super(message);
    this.name = "BoatIssueVmError";
    this.code = code;
  }
}

export type BoatIssueVmOptions = {
  boat: BoatProvider;
  requireInboundBeforeBootstrap?: boolean;
  vmBootstrap?: BoatVmBootstrap;
  bootstrap: ExeDevBootstrap;
  queue: StartQueue;
  readToken: ExeDevTokenReader;
  remember: (name: string, id: string) => void | Promise<void>;
  clock?: BootstrapClock;
  pollMs?: number;
  readyMs?: number;
  sleepMs?: number;
  wakeMs?: number;
  installMs?: number;
};

export type BoatIssueVmCreate = {
  name: string;
  key: string;
  snapshot: string | null;
  size: ExeDevVmSize;
  packages?: string[];
  mintToken: () => Promise<string>;
  recordPackages?: () => Promise<void>;
  owned?: () => Promise<void>;
  signal?: AbortSignal;
  budgetMs?: number;
  reporter?: VmLifecycleReporter;
};

export type BoatIssueVm = EnrolledRunner & { name: string; id: string };

export type BoatIssueVms = {
  create(input: BoatIssueVmCreate): Promise<BoatIssueVm>;
  sleep(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  remove(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
};

const SYSTEM_CLOCK: BootstrapClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function createBoatIssueVms(options: BoatIssueVmOptions): BoatIssueVms {
  const { boat, bootstrap, queue } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const pollMs = options.pollMs ?? 1_000;

  async function queueKey(): Promise<string> {
    const token = (await options.readToken())?.trim() ?? "";
    return `boat:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
  }

  async function state(name: string): Promise<VmState> {
    try {
      return (await boat.getVm(name)).state;
    } catch (error) {
      if (isProvisioningError(error) && error.code === "missing")
        throw new BoatIssueVmError("lost", `boat no longer lists ${name}.`);
      throw error;
    }
  }

  async function reach(
    name: string,
    want: VmState,
    ms: number,
    action: string,
    budget?: CreateBudget,
  ): Promise<void> {
    const deadline = budget?.until(ms) ?? clock.now() + ms;
    for (;;) {
      budget?.check(action);
      const seen = await state(name);
      if (seen === want) return;
      if (seen === "error")
        throw new BoatIssueVmError("failed", `boat reported an error for ${name} while ${action}.`);
      if (clock.now() >= deadline)
        throw new BoatIssueVmError(
          "timeout",
          `${name} did not finish ${action} within ${Math.round(ms / 1000)} s.`,
        );
      await clock.sleep(pollMs);
    }
  }

  async function stop(name: string, ms: number, budget?: CreateBudget): Promise<void> {
    const seen = await state(name);
    if (seen === "stopped") return;
    if (seen !== "stopping") await boat.stopVm(name);
    await reach(name, "stopped", ms, "stopping", budget);
  }

  async function resume(name: string, ms: number, budget?: CreateBudget): Promise<void> {
    const seen = await state(name);
    if (seen !== "running") {
      if (seen === "stopping") await reach(name, "stopped", ms, "stopping", budget);
      if (seen === "stopping" || seen === "stopped") {
        const key = await queueKey();
        budget?.check("waking");
        await queue.start(key, () => {
          budget?.check("waking");
          return boat.resumeVm(name);
        });
      }
    }
    await reach(name, "running", ms, "waking", budget);
  }

  async function install(name: string, token: string, budget: CreateBudget): Promise<void> {
    const started = await bootstrap.startInstall(name, token);
    if (started === "succeeded") return;
    const deadline = budget.until(options.installMs ?? 900_000);
    for (;;) {
      budget.check("reading the runner install");
      const status = await bootstrap.installStatus(name, "status-only");
      if (status === "succeeded") return;
      if (status === "failed")
        throw new BoatIssueVmError("failed", await installFailureMessage(bootstrap, name, token));
      if (clock.now() >= deadline)
        throw new BoatIssueVmError("timeout", `The runner install on ${name} did not finish.`);
      await clock.sleep(pollMs);
    }
  }

  return {
    async create(input) {
      const budget = createBudget(clock, input.name, input);
      const key = await queueKey();
      budget.check("creating the VM");
      await input.reporter?.report({ stage: "allocating" });
      const created = await queue.start(key, () => {
        budget.check("creating the VM");
        return boat.createVm(input.name, input.size, {
          key: input.key,
          ...(input.snapshot === null ? {} : { from: input.snapshot }),
        });
      });
      budget.check("recording the created VM");
      await options.remember(input.name, created.id);
      if (options.requireInboundBeforeBootstrap || options.vmBootstrap) {
        await input.reporter?.report({ stage: "securing_network" });
        budget.check("closing inbound access before bootstrap");
        await input.owned?.();
        await boat.closeInbound(input.name);
      }
      await input.reporter?.report({ stage: "booting" });
      await resume(input.name, options.readyMs ?? 120_000, budget);
      budget.check("preparing the VM");
      if (options.vmBootstrap) {
        await input.owned?.();
        budget.check("preparing the VM");
        await options.vmBootstrap.prepare(input.name, budget.within(60_000));
      } else {
        // Flag-off provisioning uses the same guest recipe, without dispatching a plugin.
        const { BOAT_PREPARE_COMMAND } = await import("../plugins");
        const prepared = await boat.execVm(input.name, BOAT_PREPARE_COMMAND, {
          timeoutMs: budget.within(60_000),
        });
        if (prepared.exitCode !== 0)
          throw new BoatIssueVmError(
            "failed",
            `Preparing ${input.name} for the runner failed: ${prepared.stderr.trim().slice(0, 300)}`,
          );
      }
      if (input.packages?.length) {
        budget.check("installing packages");
        await input.reporter?.report({ stage: "installing_packages" });
        await input.recordPackages?.();
        const installed = await boat.execVm(input.name, issueVmAptCommand(input.packages), {
          timeoutMs: budget.within(300_000),
        });
        if (installed.exitCode !== 0)
          throw new BoatIssueVmError(
            "failed",
            `Installing issue VM packages failed: ${installed.stderr.trim().slice(-300)}`,
          );
      }
      try {
        budget.check("stopping");
        await stop(input.name, options.sleepMs ?? 60_000, budget);
      } catch (error) {
        if (error instanceof BoatIssueVmError && error.code === "lost")
          throw new BoatIssueVmError(
            "retention",
            `boat deleted ${input.name} when it stopped, so issue VMs can't sleep between turns. Turn zero data retention off for the boat account, then try again.`,
          );
        throw error;
      }
      await resume(input.name, options.wakeMs ?? 120_000, budget);
      budget.check("installing the runner");
      if (options.vmBootstrap) {
        await options.vmBootstrap.install({
          name: input.name,
          reporter: input.reporter,
          deadlineAt: budget.until(options.installMs ?? 900_000),
          now: () => clock.now(),
          wait: (ms) => clock.sleep(ms),
          async assertCurrent() {
            budget.check("installing the runner");
            await input.owned?.();
            budget.check("installing the runner");
          },
          async begin() {
            const token = await input.mintToken();
            await input.owned?.();
            budget.check("starting the runner installer");
            return bootstrap.startInstall(input.name, token);
          },
          inspect: () => bootstrap.installStatus(input.name, "status-only"),
        });
      } else await install(input.name, await input.mintToken(), budget);
      budget.check("staging the enrollment token");
      await bootstrap.stageToken(input.name, await input.mintToken());
      budget.check("joining the tailnet");
      await bootstrap.joinTailnet(input.name);
      budget.check("enrolling the runner");
      await input.owned?.();
      const enrolled = await bootstrap.enroll(input.name);
      budget.check("starting the runner");
      await input.owned?.();
      await bootstrap.startRunner(input.name, "issue-vm");
      budget.check("closing inbound access");
      await input.owned?.();
      await boat.closeInbound(input.name);
      return { name: input.name, id: created.id, ...enrolled };
    },

    async sleep(name, reporter) {
      await reporter?.report({ stage: "sleeping" });
      const seen = await state(name);
      if (seen === "stopped") return;
      if (seen === "stopping") return reach(name, "stopped", options.sleepMs ?? 60_000, "stopping");
      if (seen !== "running")
        throw new BoatIssueVmError("failed", `${name} can't sleep while it is ${seen}.`);
      const checked = await boat.execVm(name, ISSUE_VM_SLEEP_CHECK, { timeoutMs: 60_000 });
      if (checked.exitCode !== 0)
        throw new BoatIssueVmError(
          "failed",
          `${name} can't sleep yet: ${checked.stderr.trim().slice(0, 300) || "the sign-in check failed"}`,
        );
      await stop(name, options.sleepMs ?? 60_000);
    },

    async wake(name, reporter) {
      await reporter?.report({ stage: "waking" });
      await resume(name, options.wakeMs ?? 120_000);
      // A retry can find the VM already running after a failed readback.
      if (options.requireInboundBeforeBootstrap || options.vmBootstrap) {
        await reporter?.report({ stage: "securing_network" });
        await boat.verifyInbound?.(name);
      }
    },

    async remove(name, reporter) {
      await reporter?.report({ stage: "removing" });
      return boat.deleteVm(name);
    },
  };
}

export function createBoatIssueVmDriver(vms: BoatIssueVms, options: IssueVmDriverOptions) {
  return createProviderIssueVmDriver("boat", vms, options);
}
