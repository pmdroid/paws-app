import {
  issueVmByIdSteps,
  markIssueVmPackagesSteps,
  setIssueVmProvisionedSizeSteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
} from "../db";
import { journalCaught } from "../journal";
import type { VmLifecycleReporter } from "../plugins";
import {
  isProvisioningError,
  type EnrolledRunner,
  type ExeDevBootstrap,
  type ExeDevVmSize,
  type ProviderVm,
} from "../provisioning";
import type { IssueVmCall, IssueVmDriver, IssueVmFound, IssueVmPhaseObserver } from "./lifecycle";
import { createIssueVmProgressReporter } from "./provider-progress";

import {
  DEFAULT_ISSUE_VM,
  EXE_DEV_ISSUE_VM_LIMITS,
  exeDevIssueVmSize,
  ISSUE_VM_CATALOG,
  IssueVmTooLargeError,
  largestIssueVmSize,
  requireIssueVmSize,
} from "./resources";

export type ProviderIssueVmCreate = {
  name: string;
  key: string;
  snapshot: string | null;
  size: ExeDevVmSize;
  packages?: string[];
  mintToken: () => Promise<string>;
  recordPackages?: () => Promise<void>;
  recordSize?: (size: NonNullable<IssueVm["provisionedSize"]>) => Promise<void>;
  owned?: () => Promise<void>;
  signal?: AbortSignal;
  budgetMs?: number;
  reporter?: VmLifecycleReporter;
};

export type ProviderIssueVms = {
  create(input: ProviderIssueVmCreate): Promise<EnrolledRunner>;
  sleep(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  remove(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
};

export type IssueVmDriverOptions = {
  store: Db;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  reportProviderProgress?: boolean;
  getVm(name: string): Promise<ProviderVm>;
  snapshot: (id: string) => string | null | Promise<string | null>;
  mintToken: (id: string, generation: number) => Promise<string>;
};

export class IssueVmCreateAbandonedError extends Error {
  constructor(id: string, generation: number) {
    super(`Issue VM ${id} is no longer being created by generation ${generation}`);
    this.name = "IssueVmCreateAbandonedError";
  }
}

export const issueVmName = (id: string, provider?: string) =>
  `paws-${provider === "exe-dev" ? "iv-" : ""}${id.toLowerCase()}`;

export async function installFailureMessage(
  bootstrap: Pick<ExeDevBootstrap, "installFailure">,
  vm: string,
  token: string,
): Promise<string> {
  const tail = await bootstrap.installFailure(vm, token).catch((error: unknown) => {
    journalCaught(error, "issue-vm.installFailure", null);
    return null;
  });
  return `The runner install on ${vm} failed${tail ? `: ${tail}` : "."}`;
}

export function createProviderIssueVmDriver(
  provider: "exe-dev" | "boat",
  vms: ProviderIssueVms,
  options: IssueVmDriverOptions,
): IssueVmDriver {
  const nameFor = (id: string) => issueVmName(id, provider);
  const clock = options.now ?? Date.now;
  const reporter = (
    id: string,
    operation: "create" | "sleep" | "wake" | "delete",
    call: IssueVmCall,
  ) =>
    options.reportProviderProgress
      ? createIssueVmProgressReporter(options.store, id, operation, call, clock)
      : undefined;

  return {
    async create(id, call) {
      const began = clock();
      const spec =
        (await options.store.run((q) => issueVmByIdSteps(q, id)))?.spec ?? DEFAULT_ISSUE_VM;
      const recordSize: NonNullable<ProviderIssueVmCreate["recordSize"]> = async (size) => {
        call.signal.throwIfAborted();
        await options.store.run((q) =>
          setIssueVmProvisionedSizeSteps(q, { id, generation: call.generation, size }),
        );
      };
      const selected =
        provider === "exe-dev"
          ? exeDevIssueVmSize(spec)
          : requireIssueVmSize(ISSUE_VM_CATALOG.sizes.boat, spec);
      if (selected === undefined)
        throw new IssueVmTooLargeError(spec, largestIssueVmSize(EXE_DEV_ISSUE_VM_LIMITS));
      if (selected)
        await recordSize({
          vcpus: selected.vcpus,
          memoryGb: selected.memoryGb,
          diskGb: selected.diskGb,
        });
      const { vcpus, memoryGb, diskGb } = selected ?? spec;
      const owned = async () => {
        call.signal.throwIfAborted();
        const vm = await options.store.run((q) => issueVmByIdSteps(q, id));
        call.signal.throwIfAborted();
        if (vm?.generation !== call.generation || vm.operation !== "create")
          throw new IssueVmCreateAbandonedError(id, call.generation);
      };
      const runner = await vms.create({
        name: nameFor(id),
        key: `paws-issue-vm-${id}`,
        snapshot: await options.snapshot(id),
        size: {
          cpu: vcpus,
          memoryGb,
          ...(diskGb === null ? {} : { diskGb: Math.ceil(diskGb) }),
        },
        recordSize,
        recordPackages: async () => {
          call.signal.throwIfAborted();
          const now = clock();
          await options.store.transaction(function* (q) {
            const itemId = yield* markIssueVmPackagesSteps(q, {
              id,
              generation: call.generation,
              now,
            });
            if (itemId && options.onPhase) yield* options.onPhase(q, itemId, now);
          });
        },
        ...(spec.packages.length > 0 ? { packages: spec.packages } : {}),
        mintToken: () => {
          call.signal.throwIfAborted();
          return options.mintToken(id, call.generation);
        },
        owned,
        reporter: reporter(id, "create", call),
        signal: call.signal,
        ...(call.budgetMs === undefined ? {} : { budgetMs: call.budgetMs - (clock() - began) }),
      });
      call.signal.throwIfAborted();
      const recorded = await options.store.run((q) =>
        setIssueVmRunnerSteps(q, { id, runnerId: runner.runnerId, generation: call.generation }),
      );
      if (!recorded) throw new IssueVmCreateAbandonedError(id, call.generation);
    },
    recheckWake: provider === "boat" ? (id) => vms.wake(nameFor(id)) : undefined,
    wake: (id, call) => vms.wake(nameFor(id), reporter(id, "wake", call)),
    sleep: (id, call) => vms.sleep(nameFor(id), reporter(id, "sleep", call)),
    async delete(id, call) {
      await vms.remove(nameFor(id), reporter(id, "delete", call));
    },
    async present(id) {
      return options.getVm(nameFor(id)).then(
        () => true,
        (error: unknown) => {
          if (isProvisioningError(error) && error.code === "missing") return false;
          throw error;
        },
      );
    },
    async reconcile(id): Promise<IssueVmFound> {
      const name = nameFor(id);
      const vm = await options.getVm(name).catch((error: unknown) => {
        if (isProvisioningError(error) && error.code === "missing") return null;
        throw error;
      });
      if (vm === null || vm.state === "error") return "missing";
      if (vm.state === "running") return "awake";
      if (vm.state === "stopped" || vm.state === "paused") return "asleep";
      throw new Error(`${provider} reports ${name} as ${vm.status}, which has not settled`);
    },
  };
}
