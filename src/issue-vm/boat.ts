import { createHash } from "node:crypto";
import { journal } from "../journal";
import type { JsonValue } from "../plugins";
import {
  ACCOUNT_HOMES_TMPFS_COMMAND,
  enableIssueSwap,
  isBootstrapError,
  isProvisioningError,
  type BootstrapClock,
  type EnrolledRunner,
  type RunnerBootstrap,
  type VmTokenReader,
  type RequestedVmSize,
  type VmState,
} from "../provisioning";
import {
  boatCatalogue,
  boatVmDefinition,
  type createBoatVmPlugin,
  hasBoatCode,
  type VmLifecycleReporter,
  type VmProviderPlugin,
  type VmRunnerBootstrap,
} from "../plugins";
import { ISSUE_VM_SLEEP_CHECK } from "./sleep-check";
import { createBudget, type CreateBudget } from "./budget";
import {
  createProviderIssueVmDriver,
  installFailureMessage,
  type IssueVmDriverOptions,
  type ProviderIssueVms,
} from "./driver";
import { issueVmAptCommand } from "./resources";
import type { StartQueue } from "./start-queue";

import { IssueVmLifecycleError, WakeCheckError } from "./wake-error";
export type IssueBoatVmAdapter = ReturnType<typeof createBoatVmPlugin>["adapter"];

export type PreparedSnapshots = {
  find(options?: Readonly<Record<string, JsonValue>>): Promise<string | null>;
  reject(snapshot: string, reason: string): Promise<void>;
};

export type BoatIssueVmOptions = {
  adapter: IssueBoatVmAdapter;
  bootstrap: Omit<RunnerBootstrap, "installKey">;
  prepared?: PreparedSnapshots;
  queue: StartQueue;
  readToken: VmTokenReader;
  rememberedId?: (name: string) => Promise<string | null>;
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
  size: RequestedVmSize;
  packages?: string[];
  mintToken: () => Promise<string>;
  recordPackages?: () => Promise<void>;
  owned?: () => Promise<void>;
  signal?: AbortSignal;
  budgetMs?: number;
  reporter?: VmLifecycleReporter;
};

export type BoatIssueVm = EnrolledRunner & { name: string; id: string };

export type BoatImageVm = Pick<
  BoatIssueVmCreate,
  "name" | "key" | "size" | "signal" | "budgetMs"
> & {
  ttlSeconds: number;
};

export type BoatIssueVms = {
  installImage(input: BoatImageVm & { token: string; agents: string | null }): Promise<void>;
  checkImage(input: BoatImageVm & { snapshot: string }): Promise<void>;
  create(input: BoatIssueVmCreate): Promise<BoatIssueVm>;
  sleep(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  remove(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
};

const AGENTS_MS = 10 * 60_000;

const SYSTEM_CLOCK: BootstrapClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

type RemoteVmOptions = Omit<BoatIssueVmOptions, "adapter"> & {
  provider: string;
  imageOptions?: Readonly<Record<string, JsonValue>>;
  adapter: VmProviderPlugin["adapter"];
  strategy: Extract<VmRunnerBootstrap, { kind: "remote-exec" }>;
  sleep: boolean;
};

export function createRemoteVmLifecycle(options: RemoteVmOptions) {
  const { adapter, bootstrap, queue } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const pollMs = options.pollMs ?? 1_000;

  async function queueKey(): Promise<string> {
    const token = (await options.readToken())?.trim() ?? "";
    return `${options.provider}:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
  }

  async function state(name: string): Promise<VmState> {
    const value = await adapter.status(name);
    if (value === "missing")
      throw new IssueVmLifecycleError("lost", `${options.provider} no longer lists ${name}.`);
    return value === "paused" ? "stopped" : value;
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
        throw new IssueVmLifecycleError(
          "failed",
          `${options.provider} reported an error for ${name} while ${action}.`,
        );
      if (clock.now() >= deadline)
        throw new IssueVmLifecycleError(
          "timeout",
          `${name} did not finish ${action} within ${Math.round(ms / 1000)} s.`,
        );
      await clock.sleep(pollMs);
    }
  }

  async function stop(name: string, ms: number, budget?: CreateBudget): Promise<void> {
    const seen = await state(name);
    if (seen === "stopped") return;
    if (seen !== "stopping") await adapter.sleep!(name);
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
          return adapter.wake!(name);
        });
      }
    }
    await reach(name, "running", ms, "waking", budget);
  }

  async function boot(
    input: Pick<BoatIssueVmCreate, "name" | "owned" | "reporter">,
    budget: CreateBudget,
    allocate: () => Promise<string>,
  ): Promise<string> {
    const id = (await options.rememberedId?.(input.name)) ?? (await allocate());
    await input.reporter?.report({ stage: "securing_network" });
    budget.check("closing inbound access before bootstrap");
    await input.owned?.();
    await adapter.closeInbound?.(input.name);
    await input.reporter?.report({ stage: "booting" });
    await resume(input.name, options.readyMs ?? 120_000, budget);
    budget.check("preparing the VM");
    await input.owned?.();
    budget.check("preparing the VM");
    await adapter.verifyInbound!(input.name);
    await options.strategy.prepare?.(input.name, budget.within(60_000));
    return id;
  }

  async function createVm(
    name: string,
    budget: CreateBudget,
    size: RequestedVmSize,
    request: { key: string; from: string | null; ttlSeconds?: number },
  ): Promise<string> {
    const key = await queueKey();
    budget.check("creating the VM");
    const created = await queue.start(key, () => {
      budget.check("creating the VM");
      return adapter.create(
        name,
        {
          ...size,
          ...(options.imageOptions ? { options: { ...options.imageOptions } } : {}),
          ...(request.from ? { snapshot: request.from } : {}),
          ...(request.ttlSeconds === undefined ? {} : { ttlSeconds: request.ttlSeconds }),
        },
        request.key,
      );
    });
    if (created.name !== name || !created.id)
      throw new Error("The provider returned the wrong VM.");
    // Why: Snapshot builds need the ID for cleanup even if stopped during allocation.
    if (request.ttlSeconds === undefined) budget.check("recording the created VM");
    await options.remember(name, created.id);
    return created.id;
  }

  async function proveSleep(name: string, budget: CreateBudget): Promise<void> {
    if (!options.sleep) return;
    try {
      budget.check("stopping");
      await stop(name, options.sleepMs ?? 60_000, budget);
    } catch (error) {
      if (
        options.provider === "boat" &&
        error instanceof IssueVmLifecycleError &&
        error.code === "lost"
      )
        throw new IssueVmLifecycleError(
          "retention",
          `boat deleted ${name} when it stopped, so issue VMs can't sleep between turns. Turn zero data retention off for the boat account, then try again.`,
        );
      throw error;
    }
    await resume(name, options.wakeMs ?? 120_000, budget);
  }

  async function install(
    input: Pick<BoatIssueVmCreate, "name" | "owned" | "reporter" | "mintToken">,
    budget: CreateBudget,
  ): Promise<void> {
    budget.check("installing the runner");
    let installToken: string | undefined;
    const context = {
      name: input.name,
      reporter: input.reporter,
      deadlineAt: budget.until(options.installMs ?? 900_000),
      now: () => clock.now(),
      wait: (ms: number) => clock.sleep(ms),
      async assertCurrent() {
        budget.check("installing the runner");
        await input.owned?.();
        budget.check("installing the runner");
      },
      async begin() {
        const token = await input.mintToken();
        installToken = token;
        await input.owned?.();
        budget.check("starting the runner installer");
        return bootstrap.startInstall(input.name, token);
      },
      inspect: () => bootstrap.installStatus(input.name, "status-only"),
      failureMessage: () => installFailureMessage(bootstrap, input.name, installToken ?? ""),
    };
    await options.strategy.install(context);
  }

  const images: Pick<BoatIssueVms, "installImage" | "checkImage"> = {
    async installImage({ token, agents, ...input }) {
      const budget = createBudget(clock, input.name, input);
      const { name, key, size, ttlSeconds } = input;
      await boot(input, budget, () =>
        createVm(name, budget, size, { key, from: null, ttlSeconds }),
      );
      await proveSleep(name, budget);
      await adapter.verifyInbound!(name);
      await install({ name, mintToken: async () => token }, budget);
      if (agents !== null) {
        const check = () => budget.check("installing the agents");
        check();
        const began = clock.now();
        await bootstrap.installAgents(name, agents, budget.until(AGENTS_MS) - began, check);
        journal(`${options.provider}_snapshot_agents_installed ms=${clock.now() - began}`);
      }
      budget.check("clearing the VM for an image");
      await bootstrap.sealImage(name);
      await adapter.verifyInbound!(name);
    },

    async checkImage({ snapshot, ...input }) {
      const budget = createBudget(clock, input.name, input);
      const { name, key, size, ttlSeconds } = input;
      await boot(input, budget, () =>
        createVm(name, budget, size, { key, from: snapshot, ttlSeconds }),
      );
      budget.check("checking the image");
      await bootstrap.checkImage(name);
    },
  };
  return { images, boot, createVm, proveSleep, install, state, reach, stop, resume };
}

export function createBoatIssueVms(options: BoatIssueVmOptions): BoatIssueVms {
  const { adapter, bootstrap } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const { images, boot, createVm, proveSleep, install, state, reach, stop, resume } =
    createRemoteVmLifecycle({
      ...options,
      provider: "boat",
      strategy: adapter.bootstrap,
      sleep: true,
    });
  return {
    ...images,
    async create(input) {
      const budget = createBudget(clock, input.name, input);
      const began = clock.now();
      const { name, key, size } = input;
      let prepared: string | null = null;
      const id = await boot(input, budget, async () => {
        await input.reporter?.report({ stage: "allocating" });
        prepared = input.snapshot === null ? ((await options.prepared?.find()) ?? null) : null;
        if (prepared !== null)
          try {
            return await createVm(name, budget, size, { key, from: prepared });
          } catch (error) {
            const missing = isProvisioningError(error) && error.code === "missing";
            // Why: An interrupted create may have used this key without the snapshot; that VM is reused.
            if (!missing && !hasBoatCode(error, "idempotency_key_reused")) throw error;
            const lost = prepared;
            prepared = null;
            if (missing) await options.prepared?.reject(lost, "boat no longer has it");
            return createVm(name, budget, size, {
              key: missing ? `${key}-base` : key,
              from: null,
            });
          }
        return createVm(name, budget, size, { key, from: input.snapshot });
      });
      if (input.packages?.length) {
        budget.check("installing packages");
        await input.reporter?.report({ stage: "installing_packages" });
        await input.recordPackages?.();
        const installed = await adapter.exec(name, issueVmAptCommand(input.packages), {
          timeoutMs: budget.within(300_000),
        });
        if (installed.exitCode !== 0)
          throw new IssueVmLifecycleError(
            "failed",
            `Installing issue VM packages failed: ${installed.stderr.trim().slice(-300)}`,
          );
      }
      if (prepared === null) await proveSleep(name, budget);
      else
        try {
          budget.check("checking the prepared snapshot");
          await bootstrap.checkImage(name);
        } catch (error) {
          if (isBootstrapError(error) && !isProvisioningError(error.cause))
            await options.prepared?.reject(prepared, error.message);
          throw error;
        }
      await install(input, budget);
      const enrolled = await adapter.bootstrap.launch(
        input.name,
        async () => {
          await input.owned?.();
          budget.check("staging the enrollment token");
          await bootstrap.stageToken(input.name, await input.mintToken());
          budget.check("joining the tailnet");
          await bootstrap.joinTailnet(input.name);
          budget.check("enrolling the runner");
          await input.owned?.();
          return bootstrap.enroll(input.name);
        },
        async () => {
          await input.owned?.();
          budget.check("starting the runner");
          await bootstrap.startRunner(input.name, "issue-vm");
          budget.check("closing inbound access");
          await input.owned?.();
        },
      );
      journal(
        `issue_vm_created vm=${name} image=${prepared === null ? "no" : "yes"} ms=${clock.now() - began}`,
      );
      return { name, id, ...enrolled };
    },

    async sleep(name, reporter) {
      await reporter?.report({ stage: "sleeping" });
      const seen = await state(name);
      if (seen === "stopped") return;
      if (seen === "stopping") return reach(name, "stopped", options.sleepMs ?? 60_000, "stopping");
      if (seen !== "running")
        throw new IssueVmLifecycleError("failed", `${name} can't sleep while it is ${seen}.`);
      const checked = await adapter.exec(name, ISSUE_VM_SLEEP_CHECK, { timeoutMs: 60_000 });
      if (checked.exitCode !== 0)
        throw new IssueVmLifecycleError(
          "failed",
          `${name} can't sleep yet: ${checked.stderr.trim().slice(0, 300) || "the sign-in check failed"}`,
        );
      await stop(name, options.sleepMs ?? 60_000);
    },

    async wake(name, reporter) {
      await reporter?.report({ stage: "waking" });
      await resume(name, options.wakeMs ?? 120_000);
      // Invariant: A retry can find the VM already running after a failed readback.
      await reporter?.report({ stage: "securing_network" });
      let check = "failed its network check";
      try {
        await adapter.verifyInbound(name);
        check = "woke without its account homes on a tmpfs";
        const result = await adapter.exec(name, ACCOUNT_HOMES_TMPFS_COMMAND, { timeoutMs: 60_000 });
        if (result.exitCode !== 0) throw new Error(result.stderr || "mount failed");
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new WakeCheckError(`${name} ${check}: ${reason.slice(0, 300)}`);
      }
      await enableIssueSwap(name, (command) => adapter.exec(name, command, { timeoutMs: 10000 }));
    },

    async remove(name, reporter) {
      await reporter?.report({ stage: "removing" });
      return adapter.delete(name);
    },
  };
}

export function createBoatIssueVmDriver(vms: ProviderIssueVms, options: IssueVmDriverOptions) {
  return createProviderIssueVmDriver(
    { id: boatVmDefinition.name, ...boatVmDefinition.vm, catalogue: boatCatalogue },
    vms,
    options,
  );
}
