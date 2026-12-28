import { providerOrderSteps } from "./provider-order";
import { RUNNER_ONLINE_MS } from "../runner-placement";
import {
  afterCommit,
  deleteIssueVmOversizeSteps,
  errorText,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  openVmAllocationsSteps,
  issueVmBuild,
  ISSUE_VM_ANSWER_GRACE_MS,
  ISSUE_VM_KEEP_ITEM_STATES,
  upsertIssueVmOversizeSteps,
  latestItemIssueVmSteps,
  listRepositoryCandidatesSteps,
  liveHostIssueVmsSteps,
  liveIssueVmItemsSteps,
  fixWorkPayerSteps,
  reusableIssueVmSteps,
  reuseIssueVmSteps,
  runnerStandingSteps,
  runnerOccupancySteps,
  taskNeedsNoRepositorySteps,
  undeletedFailedIssueVmsSteps,
  workPayerSteps,
  workspaceVmHostsSteps,
  type Db,
  type IssueVm,
  type IssueVmProvider,
  type IssueVmSpec,
  type ProbeProfile,
  type Q,
  type Steps,
  type VmHostMachine,
  type VmHostRow,
} from "../db";
import type { RepositoryBinding, VmProviderCatalogue } from "../core";
import { readVmProviderToken, type VmSizes } from "../config";
import { journal, journalCaught } from "../journal";
import { MICROVM_SIZES, vmHostFits } from "../vm-hosts";
import type { RepositoryVm } from "../repository-config";
import {
  DEFAULT_ISSUE_VM,
  confirmedIssueVmQuote,
  IssueVmTooLargeError,
  largestIssueVmSize,
  smallestIssueVmSize,
  resolveIssueVm,
  limitTestGrowth,
} from "./resources";
import {
  heldIssueVmProvidersSteps,
  issueVmAdmissionSteps,
  issueVmAllowanceSteps,
  issueVmWakeAdmissionSteps,
  type IssueVmAdmission,
} from "./admission";
import {
  createIssueVmLifecycle,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  type IssueVmDriver,
  type IssueVmPhaseObserver,
} from "./lifecycle";
import { issueVmAgentSteps } from "./agent-ready";
import { createHostIssueVmDriver } from "./host";
import { createCloudIssueVmDrivers, type CloudIssueVmDriverOptions } from "./cloud";
import { createIssueVmDeleter, issueVmIdleCutoffSteps } from "./delete";
import { createIssueVmReplacer } from "./replace";

export const ISSUE_VM_SWEEP_JOB = "issue-vm.sweep";
export const ISSUE_VM_SWEEP_EVERY_MS = 15_000;

const LIVE = ["creating", "awake", "asleep", "unknown"];

const MAX_SIZED_CANDIDATES = 8;

type IssueVmPlacement = { runnerId: string } | { wait: string } | { prepare: true };

type RepositoryVmSource = Readonly<{
  name: string;
  read: () => RepositoryVm | undefined;
  testNeed?: () => { cpus: number; memoryGb: number } | undefined;
}>;

type IssueVmRepository =
  | Readonly<{ kind: "repository"; source: RepositoryVmSource }>
  | Readonly<{ kind: "choosing"; candidates: readonly RepositoryVmSource[] }>
  | Readonly<{ kind: "none" }>;

export function* itemIssueVmRepositorySteps(
  q: Q,
  input: {
    itemId: string;
    source: (repository: RepositoryBinding) => RepositoryVmSource;
    /* Why: Null means an intake VM starts before anyone has picked the repository. */
    admitted?: RepositoryBinding | null;
    configured: readonly RepositoryBinding[];
  },
): Steps<IssueVmRepository> {
  const { itemId, source, admitted } = input;
  const bound = yield* getWorkItemRepositorySteps(q, itemId);
  if (bound) return { kind: "repository", source: source(bound) };
  if (yield* taskNeedsNoRepositorySteps(q, itemId)) return { kind: "none" };
  if (admitted) return { kind: "repository", source: source(admitted) };
  if (admitted === undefined) return { kind: "choosing", candidates: [] };
  const item = yield* getWorkItemSteps(q, itemId);
  const candidates = yield* listRepositoryCandidatesSteps(
    q,
    item ?? { sessionKey: null },
    input.configured,
  );
  return candidates.length === 0
    ? { kind: "none" }
    : { kind: "choosing", candidates: candidates.map(source) };
}

function largestSpec(specs: IssueVmSpec[]): IssueVmSpec {
  const disks = specs.flatMap((spec) => (spec.diskGb === null ? [] : [spec.diskGb]));
  return {
    vcpus: Math.max(...specs.map((spec) => spec.vcpus)),
    memoryGb: Math.max(...specs.map((spec) => spec.memoryGb)),
    diskGb: disks.length === 0 ? null : Math.max(...disks),
    packages: [...new Set(specs.flatMap((spec) => spec.packages))],
  };
}

type IssueVmDispatchInput = {
  probeAgent?: string;
  probeProfiles?: ProbeProfile[];
  workspaceId: string;
  itemId: string;
  memberUserId: string;
  providers: readonly IssueVmProvider[];
  // Why: The one server type of a provider that keeps its own settings.
  ownSizes?: Readonly<Record<string, NonNullable<IssueVm["provisionedSize"]>>>;
  now: number;
  repository: IssueVmRepository;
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

function* availableProvidersSteps(
  q: Q,
  workspaceId: string,
  providers: readonly IssueVmProvider[],
  at: number,
) {
  const held = yield* heldIssueVmProvidersSteps(q, workspaceId, at);
  const reserved = yield* openVmAllocationsSteps(q);
  return providers.filter(
    (provider) => !held.includes(provider) && !reserved.some((row) => row.provider === provider),
  );
}

function* configuredProvidersSteps(
  q: Q,
  { workspaceId, providers }: Pick<IssueVmDispatchInput, "workspaceId" | "providers">,
) {
  const configuredHosts = providers.includes("host")
    ? yield* workspaceVmHostsSteps(q, workspaceId)
    : [];
  const catalogues: readonly VmProviderCatalogue[] = q.vmProviders ?? [];
  const cloudProviders = catalogues.filter(
    ({ id, verifiesInbound, catalogue, allocationLedger }) =>
      verifiesInbound !== false &&
      (catalogue.billedWhile === "awake" || allocationLedger) &&
      providers.includes(id),
  );
  return { configuredHosts, cloudProviders };
}

/* Why: Work never falls back to another kind of machine, so an item with no VM to run in always says what it waits for. */
function* noIssueVmSteps(q: Q, given: IssueVmDispatchInput): Steps<{ wait: string }> {
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, given);
  if (configuredHosts.length === 0 && cloudProviders.length === 0)
    return {
      wait: "Waiting for an issue VM: no VM host or cloud provider is set up. An admin can add one under Workspace › Issue VMs",
    };
  const held = (yield* heldIssueVmProvidersSteps(q, given.workspaceId, given.now)).filter(
    (provider) => given.providers.includes(provider),
  );
  return {
    wait: held.length
      ? `Waiting for an issue VM: ${held.join(" and ")} refused to create VMs. Paws tries again within 30 minutes`
      : "Waiting for an issue VM: no VM provider can take this item right now",
  };
}

export function* canCreateIssueVmSteps(
  q: Q,
  input: Pick<IssueVmDispatchInput, "workspaceId" | "memberUserId" | "providers"> & { at: number },
): Steps<boolean> {
  const providers = yield* availableProvidersSteps(q, input.workspaceId, input.providers, input.at);
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, {
    ...input,
    providers,
  });
  return (
    (configuredHosts.length > 0 || cloudProviders.length > 0) &&
    (yield* issueVmAllowanceSteps(q, input)) > 0
  );
}

function cloudChoices(
  providers: readonly VmProviderCatalogue[],
  input: IssueVmDispatchInput,
  spec: IssueVmSpec,
) {
  return providers.flatMap(({ id, catalogue, firstBoot, allocationLedger }) => {
    // Invariant: Hetzner uses only the separately admitted operator-owned allocation.
    if (id === "hetzner") {
      const size = input.ownSizes?.[id];
      return size && !spec.packages.length
        ? [{ id, sizes: [size], fits: !!smallestIssueVmSize([size], spec) }]
        : [];
    }
    if (firstBoot && spec.packages.length) return [];
    const sizes = (catalogue.limits ?? catalogue.sizes()).map(
      ({ cpu: vcpus, memoryGb, diskGb }) => ({ vcpus, memoryGb, diskGb }),
    );
    const choice = catalogue.smallest({
      cpu: spec.vcpus,
      memoryGb: spec.memoryGb,
      diskGb: spec.diskGb ?? 0,
    });
    if (choice && confirmedIssueVmQuote(catalogue, choice, allocationLedger) === null) return [];
    const fits =
      !!choice &&
      choice.cpu >= spec.vcpus &&
      choice.memoryGb >= spec.memoryGb &&
      choice.diskGb >= (spec.diskGb ?? 0);
    return [{ id, sizes, fits }];
  });
}

function* chosenProviderSteps(
  q: Q,
  input: IssueVmDispatchInput & { held?: boolean },
  spec: IssueVmSpec,
  latest: IssueVm | null,
  repository?: string | null,
): Steps<
  | { provider: IssueVmProvider; hostRunnerId: string | null }
  | { wait: string; provider?: IssueVmProvider }
  | null
> {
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
  const choices = cloudChoices(cloudProviders, input, spec);
  const fits = new Set(choices.filter((p) => p.fits).map((p) => p.id));
  const { workspaceId, now } = input;
  const write = input.create !== false;
  if (write && typeof repository === "string" && (fits.size || fittingHosts.length > 0))
    yield* deleteIssueVmOversizeSteps(q, workspaceId, repository);
  if (
    typeof repository === "string" &&
    !input.held &&
    !fits.size &&
    fittingHosts.length === 0 &&
    configuredHosts.every((host) => host.cpuCount !== null && host.memoryTotalBytes !== null) &&
    (choices.length || configuredHosts.length > 0)
  ) {
    const sizes = configuredHosts.map(({ cpuCount, memoryTotalBytes, host }) => {
      const cpu = Math.min(32, Math.max(0, cpuCount! - host.reserveVcpus));
      const memory = Math.floor(memoryTotalBytes! / 1024 ** 3 - host.reserveMemoryGb);
      return { vcpus: cpu, memoryGb: Math.min(128, Math.max(0, memory)), diskGb: 500 };
    });
    const largest = largestIssueVmSize([...sizes, ...choices.flatMap((p) => p.sizes)]);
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
  for (const provider of yield* providerOrderSteps(q, workspaceId))
    if (fits.has(provider)) return { provider, hostRunnerId: null };
  return hostWait === null
    ? null
    : { wait: hostWait, ...(fittingHosts.length > 0 ? { provider: "host" as const } : {}) };
}

function* testSizedSteps(
  q: Q,
  input: IssueVmDispatchInput,
  sources: readonly RepositoryVmSource[],
  files: RepositoryVm[],
) {
  const base = largestSpec(files.map((file) => resolveIssueVm(file)));
  const desired = largestSpec(
    files.map((file, i) => resolveIssueVm(file, sources[i]?.testNeed?.())),
  );
  if (base.vcpus === desired.vcpus && base.memoryGb === desired.memoryGb) return base;
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, input);
  // Why: Hosts round requests up to discrete shapes. Six free CPUs can fit a four-CPU VM, not an eight-CPU one.
  const sizes: { vcpus: number; memoryGb: number; diskGb: number }[] = [];
  for (const machine of configuredHosts)
    for (const vcpus of MICROVM_SIZES.vcpus)
      for (const memoryGb of MICROVM_SIZES.memoryGb)
        if (vmHostFits(machine, machine.host, { ...base, vcpus, memoryGb }, []))
          sizes.push({ vcpus, memoryGb, diskGb: base.diskGb ?? machine.host.vmDiskGb });
  for (const p of cloudChoices(cloudProviders, input, base)) sizes.push(...p.sizes);
  return limitTestGrowth(base, desired, sizes);
}

function* creatingWaitSteps(q: Q, vm: IssueVm) {
  const agent = vm.runnerId === null ? null : yield* issueVmAgentSteps(q, vm);
  if (!agent || agent.ready) return "Waiting for its issue VM to be created";
  return `Waiting for its issue VM: ${agent.line}`;
}

export function* issueVmPlacementSteps(q: Q, given: IssueVmDispatchInput): Steps<IssueVmPlacement> {
  let latest = yield* latestItemIssueVmSteps(q, given.itemId);
  if (given.create !== false && !hasLiveIssueVm(latest)) {
    yield* getWorkItemSteps(q, given.itemId, true);
    latest = yield* latestItemIssueVmSteps(q, given.itemId);
  }
  if (
    latest &&
    latest.deletedAt === null &&
    latest.provider !== "host" &&
    !q.vmProviders?.some((p) => p.id === latest?.provider)
  )
    return { wait: "The plugin for this VM is missing" };
  if (
    latest?.provider === "hetzner" &&
    latest.deletedAt === null &&
    !given.providers.includes("hetzner")
  )
    return { wait: "Waiting for its Hetzner VM to drain" };
  if (latest && latest.deletedAt === null && !given.providers.includes(latest.provider))
    return { wait: "Waiting for its issue VM provider to be enabled" };
  const providers = hasLiveIssueVm(latest)
    ? given.providers
    : yield* availableProvidersSteps(q, given.workspaceId, given.providers, given.now);
  const input = { ...given, providers, held: providers.length < given.providers.length };
  if (input.providers.length === 0) return yield* noIssueVmSteps(q, given);
  const { workspaceId, itemId, memberUserId, now } = input;
  const write = input.create !== false;
  if (!hasLiveIssueVm(latest) && (yield* issueVmAllowanceSteps(q, { ...input, at: now })) === 0)
    return {
      wait: "Waiting for an issue VM: its owner may not use any. An admin can raise the limit under Workspace › Issue VMs",
    };
  let spec = issueVmBuild(latest?.spec ?? DEFAULT_ISSUE_VM);
  let chosen = yield* chosenProviderSteps(q, input, spec, latest);
  if (
    (!latest || latest.deletedAt !== null) &&
    (chosen ||
      input.repository.kind === "repository" ||
      (input.repository.kind === "choosing" && input.repository.candidates.length > 0))
  ) {
    const { repository } = input;
    if (repository.kind === "choosing" && repository.candidates.length === 0)
      return { prepare: true };
    if (repository.kind === "repository") {
      const { name, read } = repository.source;
      const file = read();
      if (!file) return { wait: "Reading the repository VM requirements" };
      spec = yield* testSizedSteps(q, input, [repository.source], [file]);
      chosen = yield* chosenProviderSteps(q, input, spec, latest, name);
    } else if (
      repository.kind === "choosing" &&
      repository.candidates.length <= MAX_SIZED_CANDIDATES
    ) {
      const files = repository.candidates.map((candidate) => candidate.read());
      if (files.includes(undefined)) return { wait: "Reading the repository VM requirements" };
      const merged = yield* testSizedSteps(
        q,
        input,
        repository.candidates,
        files as RepositoryVm[],
      );
      const sized = yield* chosenProviderSteps(q, input, merged, latest, null);
      if (sized?.provider !== undefined) {
        spec = merged;
        chosen = sized;
      } else if (write)
        afterCommit(q, () =>
          journal(
            `issue_vm_candidates_too_large item=${itemId} vcpus=${merged.vcpus} memory_gb=${merged.memoryGb} disk_gb=${merged.diskGb}`,
          ),
        );
    }
  }
  if (chosen === null) return yield* noIssueVmSteps(q, given);
  if (!hasLiveIssueVm(latest) && chosen.provider !== undefined) {
    const request = { workspaceId, memberUserId, itemId, provider: chosen.provider, spec, now };
    const paidBy = write
      ? yield* fixWorkPayerSteps(q, workspaceId, itemId)
      : yield* workPayerSteps(q, workspaceId, itemId);
    const candidate =
      (q.vmProviders ?? []).find((p) => p.id === chosen.provider)?.reuseSleeping === false
        ? null
        : yield* reusableIssueVmSteps(q, {
            ...request,
            asleepAfter: yield* issueVmIdleCutoffSteps(q, now),
            claim: write,
            paidBy,
          });
    const { probeAgent, probeProfiles } = input;
    if (candidate) {
      const admission = yield* issueVmWakeAdmissionSteps(q, {
        ...request,
        provisionedSize: candidate.provisionedSize,
        at: now,
      });
      if (!admission.ok) return { wait: refusalLine(admission) };
      if (!write) return { prepare: true };
      if (yield* reuseIssueVmSteps(q, { ...request, probeAgent, probeProfiles }, candidate)) {
        afterCommit(q, () =>
          journal(`issue_vm_reused vm=${candidate.id} from=${candidate.itemId} item=${itemId}`),
        );
        yield* requestIssueVmAwakeSteps(q, request);
        return { wait: "Waiting for its issue VM to wake" };
      }
    }
  }
  if ("wait" in chosen) return { wait: chosen.wait };
  const { provider, hostRunnerId } = chosen;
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
            ? yield* creatingWaitSteps(q, latest)
            : "Waiting for its issue VM to wake",
      };
    }
    const admission = yield* issueVmAdmissionSteps(q, {
      workspaceId,
      memberUserId,
      provider,
      spec,
      at: now,
    });
    return admission.ok ? { prepare: true } : { wait: refusalLine(admission) };
  }
  const request = { workspaceId, itemId, memberUserId, provider, now };
  const readiness = yield* requestIssueVmAwakeSteps(q, {
    ...request,
    hostRunnerId,
    spec: {
      ...spec,
      ...(input.probeAgent ? { probeAgent: input.probeAgent } : {}),
      ...(input.probeProfiles ? { probeProfiles: input.probeProfiles } : {}),
    },
  });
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
          ? yield* creatingWaitSteps(q, vm)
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

function* followIssueVmItemsSteps(
  q: Q,
  now: number,
  onPhase?: IssueVmPhaseObserver,
  canPlace?: (provider: string) => boolean | undefined,
) {
  for (const { vm, itemState, itemStateSince } of yield* liveIssueVmItemsSteps(q)) {
    if (onPhase) yield* onPhase(q, vm.itemId, now);
    const drain = itemState === "queued" && canPlace?.(vm.provider) === false;
    if (drain || !ISSUE_VM_KEEP_ITEM_STATES.includes(itemState)) {
      if (
        itemState === "awaiting_input" &&
        vm.state === "awake" &&
        itemStateSince !== null &&
        itemStateSince > now - ISSUE_VM_ANSWER_GRACE_MS
      )
        continue;
      if (itemState === "cancelled" && vm.runnerId && vm.want === "awake") {
        const runner = yield* runnerStandingSteps(q, vm.runnerId);
        if (
          runner?.status === "active" &&
          runner.revokedAt === null &&
          runner.lastSeenAt !== null &&
          runner.lastSeenAt > now - RUNNER_ONLINE_MS &&
          (yield* runnerOccupancySteps(q, vm.runnerId, now)).occupied > 0
        )
          continue;
      }
      if (yield* requestIssueVmAsleepSteps(q, { itemId: vm.itemId }))
        journal(`issue_vm_sleep_requested vm=${vm.id} item=${vm.itemId} state=${itemState}`);
    } else if (itemState !== "queued" && vm.want === "asleep")
      yield* requestIssueVmAwakeSteps(q, { ...vm, now });
  }
}

export type IssueVmDrivers = Partial<Record<IssueVmProvider, IssueVmDriver>>;

export function enabledIssueVmProviders(drivers: IssueVmDrivers, home: string, sizes?: VmSizes) {
  return (Object.keys(drivers) as IssueVmProvider[]).filter((provider) => {
    if (provider === "host") return true;
    if (provider === "hetzner") return false; // Invariant: Requires separate operator-owned, metered admission.
    if (drivers[provider]?.placementProblem || sizes?.offProviders?.includes(provider))
      return false;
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
  options: {
    drivers: IssueVmDrivers;
    now?: () => number;
    onPhase?: IssueVmPhaseObserver;
    // Why: Answers only for providers that keep their own settings. Their queued VMs stop when it says no.
    canPlace?: (provider: string) => boolean | undefined;
  },
) {
  const now = options.now ?? Date.now;
  const lifecycle = createIssueVmLifecycle(store, options);
  const replacer = createIssueVmReplacer(store, options);
  const deleter = createIssueVmDeleter(store, options);
  let stopping: Promise<void> | undefined;
  const sweep = async () => {
    if (stopping) return;
    await deleter.claim();
    await store.transaction((q) =>
      followIssueVmItemsSteps(q, now(), options.onPhase, options.canPlace),
    );
    if (stopping) return;
    await Promise.all([lifecycle.sweep(), deleter.sweep()]);
    if (stopping) return;
    const { onPhase } = options;
    if (onPhase) {
      const failed = await store.run(undeletedFailedIssueVmsSteps);
      for (const vm of failed) await store.transaction((q) => onPhase(q, vm.itemId, now()));
    }
    await replacer.sweep().catch((error: unknown) => {
      journal(`issue_vm_replace_sweep_failed error=${JSON.stringify(errorText(error))}`);
    });
  };
  return Object.assign(sweep, {
    start: (id: string) => (stopping ? Promise.resolve() : lifecycle.start(id)),
    stop: () => (stopping ??= lifecycle.stop()),
  });
}
