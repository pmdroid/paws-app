import {
  issueVmByIdSteps,
  markIssueVmPackagesSteps,
  setIssueVmProvisionedSizeSteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
} from "../db";
import { journalCaught } from "../journal";
import {
  isProvisioningError,
  type EnrolledRunner,
  type ExeDevBootstrap,
  type ExeDevVmSize,
  type ProviderVm,
} from "../provisioning";
import type { IssueVmDriver, IssueVmFound, IssueVmPhaseObserver } from "./lifecycle";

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
};

export type ProviderIssueVms = {
  create(input: ProviderIssueVmCreate): Promise<EnrolledRunner>;
  sleep(name: string): Promise<void>;
  wake(name: string): Promise<void>;
  remove(name: string): Promise<"deleted" | "missing">;
};

export type IssueVmDriverOptions = {
  store: Db;
  now?: () => number;
  onPhase?: IssueVmPhaseObserver;
  getVm(name: string): Promise<ProviderVm>;
  snapshot: (id: string) => string | null | Promise<string | null>;
  mintToken: (id: string) => Promise<string>;
};

export const issueVmName = (id: string, provider?: string) =>
  `paws-${provider === "exe-dev" ? "iv-" : ""}${id.toLowerCase()}`;

export async function installFailureMessage(
  bootstrap: ExeDevBootstrap,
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
  provider: "exe-dev" | "boat" | "instabox",
  vms: ProviderIssueVms,
  options: IssueVmDriverOptions,
): IssueVmDriver {
  const nameFor = (id: string) => issueVmName(id, provider);
  return {
    async create(id, call) {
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
          : provider === "boat"
            ? requireIssueVmSize(ISSUE_VM_CATALOG.sizes.boat, spec)
            : null;
      if (selected === undefined)
        throw new IssueVmTooLargeError(spec, largestIssueVmSize(EXE_DEV_ISSUE_VM_LIMITS));
      if (selected)
        await recordSize({
          vcpus: selected.vcpus,
          memoryGb: selected.memoryGb,
          diskGb: selected.diskGb,
        });
      const { vcpus, memoryGb, diskGb } = selected ?? spec;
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
          const now = (options.now ?? Date.now)();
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
        mintToken: () => options.mintToken(id),
      });
      call.signal.throwIfAborted();
      await options.store.run((q) => setIssueVmRunnerSteps(q, { id, runnerId: runner.runnerId }));
    },
    wake: (id) => vms.wake(nameFor(id)),
    sleep: (id) => vms.sleep(nameFor(id)),
    async delete(id) {
      await vms.remove(nameFor(id));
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
