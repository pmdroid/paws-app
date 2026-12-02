import {
  errorText,
  latestItemIssueVmSteps,
  liveHostIssueVmsSteps,
  liveIssueVmItemsSteps,
  workspaceVmHostsSteps,
  type Db,
  type IssueVm,
  type IssueVmProvider,
  type IssueVmSpec,
  repositoryVmSettingsSteps,
  type Q,
  type Steps,
  type VmHostMachine,
  type VmHostRow,
} from "../db";
import { journal } from "../journal";
import { vmHostFits } from "../vm-hosts";
import type { RepositoryVm } from "../repository-config";
import { DEFAULT_ISSUE_VM, resolveIssueVm } from "./resources";
import type { IssueVmAdmission } from "./admission";
import { issueVmSpendLimitSteps } from "./spend";
import {
  createIssueVmLifecycle,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  type IssueVmDriver,
} from "./lifecycle";
import { createHostIssueVmDriver } from "./host";
import { createCloudIssueVmDrivers, type CloudIssueVmDriverOptions } from "./cloud";
import { createIssueVmDeleter } from "./delete";
import { createIssueVmReplacer } from "./replace";

export const ISSUE_VM_SWEEP_JOB = "issue-vm.sweep";
export const ISSUE_VM_SWEEP_EVERY_MS = 15_000;

const AWAKE_ITEM_STATES = ["running", "verifying", "recovering"];
const KEEP_ITEM_STATES = [...AWAKE_ITEM_STATES, "queued"];
const LIVE = ["creating", "awake", "asleep", "unknown"];
const CLOUD_PROVIDERS = ["boat", "instabox"] as const;

type IssueVmPlacement = { runnerId: string } | { wait: string } | { prepare: true };

type IssueVmDispatchInput = {
  workspaceId: string;
  itemId: string;
  memberUserId: string;
  providers: readonly IssueVmProvider[];
  now: number;
  repository?: { name: string; read: () => RepositoryVm | undefined } | null;
};

function* freeVmHostSteps(
  q: Q,
  machines: (VmHostMachine & { host: VmHostRow })[],
  spec: IssueVmSpec,
) {
  for (const machine of machines) {
    const live = yield* liveHostIssueVmsSteps(q, machine.runnerId);
    if (vmHostFits(machine, machine.host, spec, live)) return machine.runnerId;
  }
  return null;
}

function refusalLine(refusal: Exclude<IssueVmAdmission, { ok: true }>): string {
  if ("message" in refusal) return `Waiting for an issue VM: ${refusal.message}`;
  const whose = refusal.reason === "member_limit" ? "its owner" : "the workspace";
  return `Waiting for an issue VM: ${whose} already has ${refusal.inUse} of ${refusal.limit}`;
}

function* chosenProviderSteps(
  q: Q,
  input: IssueVmDispatchInput,
  spec: IssueVmSpec,
  latest: IssueVm | null,
): Steps<{ provider: IssueVmProvider; hostRunnerId: string | null } | { wait: string } | null> {
  if (
    latest !== null &&
    input.providers.includes(latest.provider) &&
    (LIVE.includes(latest.state) || (latest.state === "failed" && latest.deletedAt === null))
  )
    return { provider: latest.provider, hostRunnerId: null };
  let hostWait: string | null = null;
  if (
    input.providers.includes("host") &&
    (yield* workspaceVmHostsSteps(q, input.workspaceId)).length > 0
  ) {
    const hosts = yield* workspaceVmHostsSteps(q, input.workspaceId, input.now);
    const hostRunnerId = hosts.length === 0 ? null : yield* freeVmHostSteps(q, hosts, spec);
    if (hostRunnerId !== null) return { provider: "host", hostRunnerId };
    hostWait =
      hosts.length === 0
        ? "Waiting for a VM host to come online"
        : "Waiting for a free slot on a VM host";
  }
  const cloud = CLOUD_PROVIDERS.filter((provider) => input.providers.includes(provider));
  if (cloud.length > 0) {
    const { prices } = yield* issueVmSpendLimitSteps(q, input.workspaceId);
    const provider = cloud.find((name) => prices[name] !== null);
    if (provider !== undefined) return { provider, hostRunnerId: null };
  }
  return hostWait === null ? null : { wait: hostWait };
}

export function* issueVmPlacementSteps(
  q: Q,
  input: IssueVmDispatchInput,
): Steps<IssueVmPlacement | null> {
  if (input.providers.length === 0) return null;
  const latest = yield* latestItemIssueVmSteps(q, input.itemId);
  let spec = latest?.spec ?? DEFAULT_ISSUE_VM;
  let chosen = yield* chosenProviderSteps(q, input, spec, latest);
  if (chosen && (!latest || latest.deletedAt !== null)) {
    if (input.repository === null) return { prepare: true };
    if (input.repository) {
      const { name, read } = input.repository;
      const file = read();
      if (!file) return { wait: "Reading the repository VM requirements" };
      const [setting] = yield* repositoryVmSettingsSteps(q, input.workspaceId, [name]);
      const resolved = resolveIssueVm(file, setting);
      if (resolved.wait !== undefined) return { wait: resolved.wait };
      spec = resolved.spec;
      chosen = yield* chosenProviderSteps(q, input, spec, latest);
    }
  }
  if (chosen === null || "wait" in chosen) return chosen;
  const { provider, hostRunnerId } = chosen;
  const { workspaceId, itemId, memberUserId, now } = input;
  const request = { workspaceId, itemId, memberUserId, provider, now };
  const readiness = yield* requestIssueVmAwakeSteps(q, { ...request, hostRunnerId, spec });
  if (!readiness.ok)
    return {
      wait:
        readiness.reason === "failed"
          ? "Waiting for its issue VM to be replaced"
          : refusalLine(readiness.refusal),
    };
  const { vm } = readiness;
  if (!readiness.ready || vm.runnerId === null)
    return {
      wait:
        vm.state === "creating"
          ? "Waiting for its issue VM to be created"
          : vm.state === "deleting"
            ? "Waiting for its old issue VM to be deleted"
            : "Waiting for its issue VM to wake",
    };
  return { runnerId: vm.runnerId };
}

export function* followIssueVmItemsSteps(q: Q, now: number) {
  for (const { vm, itemState } of yield* liveIssueVmItemsSteps(q)) {
    if (!KEEP_ITEM_STATES.includes(itemState)) {
      if (yield* requestIssueVmAsleepSteps(q, { itemId: vm.itemId }))
        journal(`issue_vm_sleep_requested vm=${vm.id} item=${vm.itemId} state=${itemState}`);
    } else if (AWAKE_ITEM_STATES.includes(itemState) && vm.want === "asleep")
      yield* requestIssueVmAwakeSteps(q, { ...vm, now });
  }
}

export type IssueVmDrivers = Partial<Record<IssueVmProvider, IssueVmDriver>>;

export function createIssueVmDrivers(
  store: Db,
  override?: IssueVmDrivers,
  cloud?: Omit<CloudIssueVmDriverOptions, "store">,
): IssueVmDrivers {
  if (override) return override;
  const host = createHostIssueVmDriver({ store });
  return cloud ? { host, ...createCloudIssueVmDrivers({ store, ...cloud }) } : { host };
}

export function createIssueVmSweep(
  store: Db,
  options: { drivers: IssueVmDrivers; now?: () => number },
) {
  const now = options.now ?? Date.now;
  const lifecycle = createIssueVmLifecycle(store, options);
  const replacer = createIssueVmReplacer(store, options);
  const deleter = createIssueVmDeleter(store, options);
  return async () => {
    await deleter.claim();
    await store.transaction((q) => followIssueVmItemsSteps(q, now()));
    await Promise.all([lifecycle.sweep(), deleter.sweep()]);
    await replacer.sweep().catch((error: unknown) => {
      journal(`issue_vm_replace_sweep_failed error=${JSON.stringify(errorText(error))}`);
    });
  };
}
