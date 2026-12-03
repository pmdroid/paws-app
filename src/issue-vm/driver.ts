import { issueVmByIdSteps, setIssueVmRunnerSteps, type Db } from "../db";
import { journalCaught } from "../journal";
import {
  isProvisioningError,
  type EnrolledRunner,
  type ExeDevBootstrap,
  type ExeDevVmSize,
  type ProviderVm,
} from "../provisioning";
import type { IssueVmDriver, IssueVmFound } from "./lifecycle";

import { boatIssueVmSize, DEFAULT_ISSUE_VM } from "./resources";

export type ProviderIssueVmCreate = {
  name: string;
  key: string;
  snapshot: string | null;
  size: ExeDevVmSize;
  packages?: string[];
  mintToken: () => Promise<string>;
};

export type ProviderIssueVms = {
  create(input: ProviderIssueVmCreate): Promise<EnrolledRunner>;
  sleep(name: string): Promise<void>;
  wake(name: string): Promise<void>;
  remove(name: string): Promise<"deleted" | "missing">;
};

export type IssueVmDriverOptions = {
  store: Db;
  getVm(name: string): Promise<ProviderVm>;
  snapshot: (id: string) => string | null | Promise<string | null>;
  mintToken: (id: string) => Promise<string>;
};

export const issueVmName = (id: string) => `paws-${id.toLowerCase()}`;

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
  provider: "boat" | "instabox",
  vms: ProviderIssueVms,
  options: IssueVmDriverOptions,
): IssueVmDriver {
  return {
    async create(id, call) {
      const spec =
        (await options.store.run((q) => issueVmByIdSteps(q, id)))?.spec ?? DEFAULT_ISSUE_VM;
      const runner = await vms.create({
        name: issueVmName(id),
        key: `paws-issue-vm-${id}`,
        snapshot: await options.snapshot(id),
        size:
          provider === "boat"
            ? boatIssueVmSize(spec)
            : {
                cpu: spec.vcpus,
                memoryGb: spec.memoryGb,
                ...(spec.diskGb === null ? {} : { diskGb: Math.ceil(spec.diskGb) }),
              },
        ...(spec.packages.length > 0 ? { packages: spec.packages } : {}),
        mintToken: () => options.mintToken(id),
      });
      call.signal.throwIfAborted();
      await options.store.run((q) => setIssueVmRunnerSteps(q, { id, runnerId: runner.runnerId }));
    },
    wake: (id) => vms.wake(issueVmName(id)),
    sleep: (id) => vms.sleep(issueVmName(id)),
    async delete(id) {
      await vms.remove(issueVmName(id));
    },
    async present(id) {
      return options.getVm(issueVmName(id)).then(
        () => true,
        (error: unknown) => {
          if (isProvisioningError(error) && error.code === "missing") return false;
          throw error;
        },
      );
    },
    async reconcile(id): Promise<IssueVmFound> {
      const name = issueVmName(id);
      const vm = await options.getVm(name).catch((error: unknown) => {
        if (isProvisioningError(error) && error.code === "missing") return null;
        throw error;
      });
      if (vm === null || vm.state === "error") return "missing";
      if (vm.state === "running") return "awake";
      if (vm.state === "stopped") return "asleep";
      throw new Error(`${provider} reports ${name} as ${vm.status}, which has not settled`);
    },
  };
}
