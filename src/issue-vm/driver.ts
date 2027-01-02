import {
  issueVmByIdSteps,
  markIssueVmPackagesSteps,
  setIssueVmProvisionedSizeSteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
} from "../db";
import { journalCaught } from "../journal";
import type { VmLifecycleReporter, VmWords } from "../plugins";
import {
  isProvisioningError,
  type EnrolledRunner,
  type RunnerBootstrap,
  type RequestedVmSize,
  type ProviderVm,
} from "../provisioning";
import type { IssueVmCall, IssueVmDriver, IssueVmFound, IssueVmPhaseObserver } from "./lifecycle";
import { createIssueVmProgressReporter } from "./provider-progress";

import type { VmProviderCatalogue } from "../core";
import { knownVm } from "../plugins";
import {
  confirmedIssueVmQuote,
  DEFAULT_ISSUE_VM,
  IssueVmTooLargeError,
  largestIssueVmSize,
} from "./resources";

export type ProviderIssueVmCreate = {
  name: string;
  call?: IssueVmCall;
  key: string;
  snapshot: string | null;
  size: RequestedVmSize;
  packages?: string[];
  agentsSha256?: string | null;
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
  words?: VmWords | undefined;
  verifyWake?: (name: string) => Promise<void>;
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

export const issueVmName = (
  id: string,
  provider?: string,
  providers: readonly VmProviderCatalogue[] = [],
) =>
  ((providers.find((p) => p.id === provider) ?? knownVm(provider))?.namePrefix ?? "paws-") +
  id.toLowerCase();

export async function installFailureMessage(
  bootstrap: Pick<RunnerBootstrap, "installFailure">,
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
  provider: VmProviderCatalogue,
  vms: ProviderIssueVms,
  options: IssueVmDriverOptions,
): IssueVmDriver {
  const nameFor = (id: string) => (provider.namePrefix ?? "paws-") + id.toLowerCase();
  const checkWake = options.verifyWake ?? ((name: string) => vms.wake(name));
  const clock = options.now ?? Date.now;
  const reporter = (
    id: string,
    operation: "create" | "sleep" | "wake" | "delete",
    call: IssueVmCall,
  ) =>
    options.reportProviderProgress
      ? createIssueVmProgressReporter(options.store, id, operation, call, clock, options.words)
      : undefined;

  return {
    async create(id, call) {
      const began = clock();
      const vm = await options.store.run((q) => issueVmByIdSteps(q, id));
      const spec = vm?.spec ?? DEFAULT_ISSUE_VM;
      const recordSize: NonNullable<ProviderIssueVmCreate["recordSize"]> = async (size) => {
        call.signal.throwIfAborted();
        await options.store.run((q) =>
          setIssueVmProvisionedSizeSteps(q, { id, generation: call.generation, size }),
        );
      };
      const { catalogue } = provider;
      const selected = catalogue.smallest({
        cpu: spec.vcpus,
        memoryGb: spec.memoryGb,
        diskGb: spec.diskGb ?? 0,
      });
      if (!selected)
        throw new IssueVmTooLargeError(
          spec,
          largestIssueVmSize(
            (catalogue.limits ?? catalogue.sizes()).map(({ cpu: vcpus, memoryGb, diskGb }) => ({
              vcpus,
              memoryGb,
              diskGb,
            })),
          ),
        );
      if (confirmedIssueVmQuote(catalogue, selected, provider.allocationLedger) === null)
        throw new Error("Cannot confirm the price of this VM.");
      const { cpu, memoryGb, diskGb } = selected;
      await recordSize({ vcpus: cpu, memoryGb, diskGb });
      const owned = async () => {
        call.signal.throwIfAborted();
        const row = await options.store.run((q) => issueVmByIdSteps(q, id));
        call.signal.throwIfAborted();
        if (row?.generation !== call.generation || row.operation !== "create")
          throw new IssueVmCreateAbandonedError(id, call.generation);
      };
      await owned();
      const runner = await vms.create({
        name: nameFor(id),
        call,
        key: `paws-issue-vm-${id}`,
        snapshot: await options.snapshot(id),
        size: { cpu, memoryGb, diskGb },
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
        agentsSha256: vm?.agentsSha256 ?? null,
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
    retireInsteadOfSleep: provider.reuseSleeping === false,
    words: options.words,
    recheckWake:
      provider.recheckWake || options.verifyWake ? (id) => checkWake(nameFor(id)) : undefined,
    async wake(id, call) {
      await vms.wake(nameFor(id), reporter(id, "wake", call));
      await options.verifyWake?.(nameFor(id));
    },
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
      throw new Error(`${provider.id} reports ${name} as ${vm.status}, which has not settled`);
    },
  };
}
