import {
  deleteIssueVmOversizeSteps,
  errorText,
  listIssueVmOversizeSteps,
  upsertIssueVmOversizeSteps,
  latestItemIssueVmSteps,
  liveHostIssueVmsSteps,
  liveIssueVmItemsSteps,
  runnerStandingSteps,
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
import { readVmProviderToken, type VmSizes } from "../config";
import { journal, journalCaught } from "../journal";
import { vmHostFits } from "../vm-hosts";
import type { ExeDevVmSize } from "../provisioning";
import type { RepositoryVm } from "../repository-config";
import {
  boatIssueVmFits,
  DEFAULT_ISSUE_VM,
  IssueVmTooLargeError,
  largestBoatSize,
  largestIssueVmSize,
  fits,
  resolveIssueVm,
} from "./resources";
import { issueVmAdmissionSteps, issueVmAllowanceSteps, type IssueVmAdmission } from "./admission";
import { issueVmSpendLimitSteps, priced } from "./spend";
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
const RUNNER_ONLINE_MS = 60_000;

type IssueVmPlacement = { runnerId: string } | { wait: string } | { prepare: true };

type IssueVmDispatchInput = {
  workspaceId: string;
  itemId: string;
  memberUserId: string;
  providers: readonly IssueVmProvider[];
  exeDevSize?: ExeDevVmSize;
  now: number;
  repository?: { name: string; read: () => RepositoryVm | undefined } | null;
  /** When false, probes whether an issue VM is available without creating or waking one. */
  create?: boolean;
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

function sameSize(a: Omit<IssueVmSpec, "packages">, b: IssueVmSpec) {
  return a.vcpus === b.vcpus && a.memoryGb === b.memoryGb && a.diskGb === b.diskGb;
}

function* configuredProvidersSteps(
  q: Q,
  { workspaceId, providers }: Pick<IssueVmDispatchInput, "workspaceId" | "providers">,
) {
  const configuredHosts = providers.includes("host")
    ? yield* workspaceVmHostsSteps(q, workspaceId)
    : [];
  const enabledCloudProviders = providers.filter(priced);
  const prices =
    enabledCloudProviders.length > 0
      ? (yield* issueVmSpendLimitSteps(q, workspaceId)).prices
      : null;
  const cloudProviders = enabledCloudProviders.filter((provider) => prices?.[provider] != null);
  return { configuredHosts, cloudProviders };
}

export function* canCreateIssueVmSteps(
  q: Q,
  input: Pick<IssueVmDispatchInput, "workspaceId" | "memberUserId" | "providers"> & { at: number },
): Steps<boolean> {
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, input);
  return (
    (configuredHosts.length > 0 || cloudProviders.length > 0) &&
    (yield* issueVmAllowanceSteps(q, input)) > 0
  );
}

function* chosenProviderSteps(
  q: Q,
  input: IssueVmDispatchInput,
  spec: IssueVmSpec,
  latest: IssueVm | null,
  repository?: string,
): Steps<{ provider: IssueVmProvider; hostRunnerId: string | null } | { wait: string } | null> {
  if (
    latest !== null &&
    input.providers.includes(latest.provider) &&
    (LIVE.includes(latest.state) || (latest.state === "failed" && latest.deletedAt === null))
  )
    return { provider: latest.provider, hostRunnerId: null };
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, input);
  const fittingHosts = configuredHosts.filter((machine) =>
    vmHostFits(machine, machine.host, spec, []),
  );
  const exeDev = cloudProviders.includes("exe-dev");
  const size = input.exeDevSize;
  const exeDevSize = [
    size?.cpu ?? spec.vcpus,
    size?.memoryGb ?? spec.memoryGb,
    size?.diskGb,
  ] as const;
  const exeDevFits = exeDev && fits(exeDevSize, spec);
  const boat = cloudProviders.includes("boat");
  const instabox = cloudProviders.includes("instabox");
  const boatFits = boat && boatIssueVmFits(spec);
  const { workspaceId, now } = input;
  const write = input.create !== false;
  if (write && repository !== undefined && (exeDevFits || boatFits || fittingHosts.length > 0))
    yield* deleteIssueVmOversizeSteps(q, workspaceId, repository);
  if (
    repository !== undefined &&
    !exeDevFits &&
    !boatFits &&
    fittingHosts.length === 0 &&
    !instabox &&
    configuredHosts.every((host) => host.cpuCount !== null && host.memoryTotalBytes !== null) &&
    (exeDev || boat || configuredHosts.length > 0)
  ) {
    const sizes = configuredHosts.map(({ cpuCount, memoryTotalBytes, host }) => {
      const cpu = Math.min(32, Math.max(0, cpuCount! - host.reserveVcpus));
      const memory = Math.floor(memoryTotalBytes! / 1024 ** 3 - host.reserveMemoryGb);
      return [cpu, Math.min(128, Math.max(0, memory)), 500] as const;
    });
    const largest = largestIssueVmSize([
      ...sizes,
      ...(exeDev ? [exeDevSize] : []),
      ...(boat ? [largestBoatSize] : []),
    ]);
    const row = { ...spec, workspaceId, repository, largest, since: now };
    if (write) yield* upsertIssueVmOversizeSteps(q, row);
    return { wait: new IssueVmTooLargeError(spec, largest).message };
  }
  let hostWait: string | null = null;
  if (configuredHosts.length > 0) {
    const online = yield* workspaceVmHostsSteps(q, input.workspaceId, input.now);
    const candidates = online.filter(
      (host) =>
        repository === undefined || fittingHosts.some((fit) => fit.runnerId === host.runnerId),
    );
    const hostRunnerId = yield* freeVmHostSteps(q, candidates, spec);
    if (hostRunnerId !== null) return { provider: "host", hostRunnerId };
    hostWait =
      candidates.length === 0
        ? "Waiting for a VM host to come online"
        : "Waiting for a free slot on a VM host";
  }
  if (exeDev && (repository === undefined || exeDevFits))
    return { provider: "exe-dev", hostRunnerId: null };
  if (boat && (repository === undefined || boatFits))
    return { provider: "boat", hostRunnerId: null };
  if (instabox) {
    const [held] =
      repository === undefined ? [] : yield* listIssueVmOversizeSteps(q, workspaceId, repository);
    if (held && sameSize(held, spec))
      return { wait: new IssueVmTooLargeError(spec, held.largest).message };
    if (
      fittingHosts.length === 0 ||
      latest?.provider !== "instabox" ||
      latest.state !== "deleted" ||
      !latest.failure?.includes("is larger than any available issue VM") ||
      !sameSize(latest.spec ?? DEFAULT_ISSUE_VM, spec)
    )
      return { provider: "instabox", hostRunnerId: null };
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
      chosen = yield* chosenProviderSteps(q, input, spec, latest, name);
    }
  }
  if (chosen === null || "wait" in chosen) return chosen;
  const { provider, hostRunnerId } = chosen;
  const { workspaceId, itemId, memberUserId, now } = input;
  if (input.create === false) {
    if (latest?.state === "failed" && latest.deletedAt === null)
      return { wait: "Waiting for its issue VM to be replaced" };
    if (latest?.state === "deleting") return { wait: "Waiting for its old issue VM to be deleted" };
    if (latest !== null && LIVE.includes(latest.state)) {
      if (latest.state === "awake" && latest.operation === null && latest.runnerId !== null)
        return { runnerId: latest.runnerId };
      return {
        wait:
          latest.state === "creating"
            ? "Waiting for its issue VM to be created"
            : "Waiting for its issue VM to wake",
      };
    }
    const admission = yield* issueVmAdmissionSteps(q, {
      workspaceId,
      memberUserId,
      provider,
      at: now,
    });
    return admission.ok ? { prepare: true } : { wait: refusalLine(admission) };
  }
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
  const standing = yield* runnerStandingSteps(q, vm.runnerId);
  if (standing !== null) {
    if (standing.revokedAt !== null || standing.status === "revoked")
      return { wait: "Waiting for its issue VM to be replaced" };
    if (standing.status !== "active")
      return { wait: "Waiting for its issue VM runner to activate" };
    if (standing.lastSeenAt === null || standing.lastSeenAt <= input.now - RUNNER_ONLINE_MS)
      return { wait: "Waiting for its issue VM runner to come online" };
  }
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

export function enabledIssueVmProviders(drivers: IssueVmDrivers, home: string, sizes?: VmSizes) {
  return (Object.keys(drivers) as IssueVmProvider[]).filter((provider) => {
    if (provider === "host") return true;
    if (sizes?.offProviders?.includes(provider)) return false;
    try {
      return readVmProviderToken(home, provider) !== null;
    } catch (error) {
      journalCaught(error, "dispatch.enabledIssueVmProviders", null);
      return false;
    }
  });
}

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
