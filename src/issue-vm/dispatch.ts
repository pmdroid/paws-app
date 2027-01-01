import { providerOrderSteps } from "./provider-order";
import { RUNNER_ONLINE_MS } from "../runner-placement";
import {
  activeIssueVmProviderHoldsSteps,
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
  runnerStandingSteps,
  runnerOccupancySteps,
  undeletedFailedIssueVmsSteps,
  workspaceVmHostsSteps,
  type Db,
  type IssueVm,
  type IssueVmProvider,
  type IssueVmSpec,
  type ProbeProfile,
  type Q,
  type Steps,
} from "../db";
import {
  ISSUE_VM_WAIT,
  type IssueVmWait,
  type RepositoryBinding,
  type VmProviderCatalogue,
} from "../core";
import { readVmProviderToken, type VmSizes } from "../config";
import { journal, journalCaught } from "../journal";
import {
  DEFAULT_VM_DISK_GB,
  MAX_VM_DISK_GB,
  MICROVM_SIZES,
  vmHostFits,
  vmHostRoom,
  type VmHostMetrics,
} from "../vm-hosts";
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
  issueVmAdmissionSteps,
  issueVmAllowanceSteps,
  issueVmLimitSteps,
  issueVmHoldReason,
  type IssueVmAdmission,
} from "./admission";
import {
  createIssueVmLifecycle,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  tellIssueVmPhaseSteps,
  type IssueVmDriver,
  type IssueVmPhaseObserver,
} from "./lifecycle";
import { issueVmAgentSteps } from "./agent-ready";
import { createHostIssueVmDriver } from "./host";
import { createCloudIssueVmDrivers, type CloudIssueVmDriverOptions } from "./cloud";
import { createIssueVmDeleter } from "./delete";
import { createIssueVmOvertime } from "./overtime";
import { createIssueVmReplacer } from "./replace";

export const ISSUE_VM_SWEEP_JOB = "issue-vm.sweep";
export const ISSUE_VM_SWEEP_EVERY_MS = 15_000;

const LIVE = ["creating", "awake", "asleep", "unknown"];

const MAX_SIZED_CANDIDATES = 8;

type VmWait = { wait: string; why: IssueVmWait };
type IssueVmPlacement = { runnerId: string } | VmWait | { prepare: true };

export type RepositoryVmSource = Readonly<{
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

/* Invariant: What picks the provider and the size, for a VM of an item and of an execution alike. */
export type IssueVmChoiceInput = {
  workspaceId: string;
  providers: readonly IssueVmProvider[];
  // Why: The one server type of a provider that keeps its own settings.
  ownSizes?: Readonly<Record<string, NonNullable<IssueVm["provisionedSize"]>>>;
  now: number;
  create?: boolean;
};

type IssueVmDispatchInput = IssueVmChoiceInput & {
  probeAgent?: string;
  probeProfiles?: ProbeProfile[];
  itemId: string;
  memberUserId: string;
  repository: IssueVmRepository;
};

function* freeVmHostSteps(
  q: Q,
  machines: (VmHostMetrics & { runnerId: string })[],
  spec: IssueVmSpec,
) {
  for (const machine of machines) {
    const live = yield* liveHostIssueVmsSteps(q, machine.runnerId);
    if (vmHostFits(machine, spec, live)) return machine.runnerId;
  }
  return null;
}

const waits = (wait: string, code: Exclude<IssueVmWait, { limit: number }>["code"]): VmWait => ({
  wait,
  why: { code },
});

const READING = waits("Reading the repository VM requirements", "reading_requirements");
const WAKING = waits("Waiting for its issue VM to wake", "waking");
const REPLACING = waits("Waiting for its issue VM to be replaced", "replacing");
const DELETING_OLD = waits("Waiting for its old issue VM to be deleted", "deleting_old");

export function refusalWait(refusal: Exclude<IssueVmAdmission, { ok: true }>): VmWait {
  if ("message" in refusal) return waits(ISSUE_VM_WAIT + refusal.message, "refused");
  const { reason: code, inUse, limit } = refusal;
  const whose = code === "member_limit" ? "its owner" : "the workspace";
  return {
    wait: `${ISSUE_VM_WAIT}${whose} already has ${inUse} of ${limit}`,
    why: { code, inUse, limit },
  };
}

export function* availableProvidersSteps(
  q: Q,
  workspaceId: string,
  providers: readonly IssueVmProvider[],
  at: number,
) {
  const held = (yield* activeIssueVmProviderHoldsSteps(q, workspaceId, at)).map(
    ({ provider }) => provider,
  );
  const reserved = yield* openVmAllocationsSteps(q);
  return providers.filter(
    (provider) => !held.includes(provider) && !reserved.some((row) => row.provider === provider),
  );
}

function* configuredProvidersSteps(
  q: Q,
  { workspaceId, providers }: Pick<IssueVmChoiceInput, "workspaceId" | "providers">,
) {
  const configuredHosts = providers.includes("host")
    ? yield* workspaceVmHostsSteps(q, workspaceId)
    : [];
  const catalogues: readonly VmProviderCatalogue[] = q.vmProviders ?? [];
  const cloudProviders = catalogues.filter(
    ({ id, verifiesNetwork, catalogue, allocationLedger }) =>
      verifiesNetwork !== false &&
      (catalogue.billedWhile === "awake" || allocationLedger) &&
      providers.includes(id),
  );
  return { configuredHosts, cloudProviders };
}

/* Why: Work never falls back to another kind of machine, so an item with no VM to run in always says what it waits for. */
export function* noIssueVmSteps(q: Q, given: IssueVmChoiceInput): Steps<VmWait> {
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, given);
  if (configuredHosts.length === 0 && cloudProviders.length === 0)
    return waits(
      `${ISSUE_VM_WAIT}no VM host or cloud provider is set up. An admin can add one under Workspace › Virtual machines`,
      "no_provider",
    );
  const held = (yield* activeIssueVmProviderHoldsSteps(q, given.workspaceId, given.now)).filter(
    ({ provider }) => given.providers.includes(provider),
  );
  return held.length
    ? waits(
        `${ISSUE_VM_WAIT}${held.map(issueVmHoldReason).join(". ")}. Paws tries again within 30 minutes`,
        "provider_held",
      )
    : waits(`${ISSUE_VM_WAIT}no VM provider can take this item right now`, "no_free_provider");
}

export function* canCreateIssueVmSteps(
  q: Q,
  input: Pick<IssueVmDispatchInput, "workspaceId" | "memberUserId" | "providers"> & {
    at: number;
    requireSlot?: boolean;
  },
): Steps<boolean> {
  const providers = yield* availableProvidersSteps(q, input.workspaceId, input.providers, input.at);
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, {
    ...input,
    providers,
  });
  return (
    (configuredHosts.length > 0 || cloudProviders.length > 0) &&
    (input.requireSlot
      ? !(yield* issueVmLimitSteps(q, input))
      : (yield* issueVmAllowanceSteps(q, input)) > 0)
  );
}

function cloudChoices(
  providers: readonly VmProviderCatalogue[],
  input: IssueVmChoiceInput,
  spec: IssueVmSpec,
) {
  return providers.flatMap(({ id, catalogue, firstBoot, allocationLedger, onlyAdminServers }) => {
    // Invariant: Such a provider uses only the server that an admin set up and priced.
    if (onlyAdminServers) {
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

export function* chosenProviderSteps(
  q: Q,
  input: IssueVmChoiceInput & { held?: boolean },
  spec: IssueVmSpec,
  latest: IssueVm | null,
  repository?: string | null,
): Steps<
  | { provider: IssueVmProvider; hostRunnerId: string | null }
  | (VmWait & { provider?: IssueVmProvider })
  | null
> {
  if (
    latest !== null &&
    input.providers.includes(latest.provider) &&
    (LIVE.includes(latest.state) || (latest.state === "failed" && latest.deletedAt === null))
  )
    return { provider: latest.provider, hostRunnerId: null };
  const { configuredHosts, cloudProviders } = yield* configuredProvidersSteps(q, input);
  const fittingHosts = configuredHosts.filter((machine) => vmHostFits(machine, spec, []));
  const hostRooms = configuredHosts.flatMap((machine) => vmHostRoom(machine) ?? []);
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
    hostRooms.length === configuredHosts.length &&
    (choices.length || configuredHosts.length > 0)
  ) {
    const sizes = hostRooms.map(({ vcpus, memoryGb }) => ({
      vcpus: Math.min(32, vcpus),
      memoryGb: Math.min(128, Math.floor(memoryGb)),
      diskGb: MAX_VM_DISK_GB,
    }));
    const largest = largestIssueVmSize([...sizes, ...choices.flatMap((p) => p.sizes)]);
    const row = { ...spec, workspaceId, repository, largest, since: now };
    if (write) yield* upsertIssueVmOversizeSteps(q, row);
    return waits(new IssueVmTooLargeError(spec, largest).message, "too_large");
  }
  let hostWait: VmWait | null = null;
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
        ? waits("Waiting for a VM host to come online", "host_offline")
        : waits("Waiting for room on a VM host", "host_full");
  }
  for (const provider of yield* providerOrderSteps(q, workspaceId))
    if (fits.has(provider)) return { provider, hostRunnerId: null };
  return hostWait === null
    ? null
    : { ...hostWait, ...(fittingHosts.length > 0 ? { provider: "host" as const } : {}) };
}

export function* testSizedSteps(
  q: Q,
  input: IssueVmChoiceInput,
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
        if (vmHostFits(machine, { ...base, vcpus, memoryGb }, []))
          sizes.push({ vcpus, memoryGb, diskGb: base.diskGb ?? DEFAULT_VM_DISK_GB });
  for (const p of cloudChoices(cloudProviders, input, base)) sizes.push(...p.sizes);
  return limitTestGrowth(base, desired, sizes);
}

export function* creatingWaitSteps(q: Q, vm: IssueVm) {
  const agent = vm.runnerId === null ? null : yield* issueVmAgentSteps(q, vm);
  if (!agent) return waits("Waiting for its issue VM to be created", "creating");
  return agent.ready
    ? waits("Waiting for its issue VM to finish starting", "finishing")
    : waits(`Waiting for its issue VM: ${agent.line}`, "installing_agent");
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
    return waits("The plugin for this VM is missing", "plugin_missing");
  if (latest && latest.deletedAt === null && !given.providers.includes(latest.provider)) {
    const own = q.vmProviders?.find((p) => p.id === latest?.provider);
    return own?.onlyAdminServers
      ? waits(`Waiting for its ${own.label} VM to drain`, "draining")
      : waits("Waiting for its issue VM provider to be enabled", "provider_disabled");
  }
  const providers = hasLiveIssueVm(latest)
    ? given.providers
    : yield* availableProvidersSteps(q, given.workspaceId, given.providers, given.now);
  const input = { ...given, providers, held: providers.length < given.providers.length };
  if (input.providers.length === 0) return yield* noIssueVmSteps(q, given);
  const { workspaceId, itemId, memberUserId, now } = input;
  const write = input.create !== false;
  if (!hasLiveIssueVm(latest) && (yield* issueVmAllowanceSteps(q, { ...input, at: now })) === 0)
    return waits(
      `${ISSUE_VM_WAIT}its owner may not use any. An admin can raise the limit under Workspace › Virtual machines`,
      "not_allowed",
    );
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
      if (!file) return READING;
      spec = yield* testSizedSteps(q, input, [repository.source], [file]);
      chosen = yield* chosenProviderSteps(q, input, spec, latest, name);
    } else if (
      repository.kind === "choosing" &&
      repository.candidates.length <= MAX_SIZED_CANDIDATES
    ) {
      const files = repository.candidates.map((candidate) => candidate.read());
      if (files.includes(undefined)) return READING;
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
  if (write && !hasLiveIssueVm(latest) && chosen.provider !== undefined)
    yield* fixWorkPayerSteps(q, workspaceId, itemId);
  if ("wait" in chosen) return { wait: chosen.wait, why: chosen.why };
  const { provider, hostRunnerId } = chosen;
  if (input.create === false) {
    if (latest?.state === "failed" && latest.deletedAt === null)
      return REPLACING;
    if (latest?.state === "deleting") return DELETING_OLD;
    if (latest !== null && LIVE.includes(latest.state)) {
      if (latest.state === "awake" && latest.operation === null && latest.runnerId !== null)
        return { runnerId: latest.runnerId };
      return latest.state === "creating" ? yield* creatingWaitSteps(q, latest) : WAKING;
    }
    const admission = yield* issueVmAdmissionSteps(q, {
      workspaceId,
      memberUserId,
      provider,
      spec,
      at: now,
    });
    return admission.ok ? { prepare: true } : refusalWait(admission);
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
    return readiness.reason === "failed" ? REPLACING : refusalWait(readiness.refusal);
  const { vm } = readiness;
  if (!readiness.ready || vm.runnerId === null)
    return vm.state === "creating"
      ? yield* creatingWaitSteps(q, vm)
      : vm.state === "deleting"
        ? DELETING_OLD
        : WAKING;
  const wait = yield* issueVmRunnerWaitSteps(q, vm.runnerId, input.now);
  return wait ?? { runnerId: vm.runnerId };
}

export function* issueVmRunnerWaitSteps(q: Q, runnerId: string, now: number): Steps<VmWait | null> {
  const standing = yield* runnerStandingSteps(q, runnerId);
  if (standing === null) return null;
  if (standing.revokedAt !== null || standing.status === "revoked")
    return REPLACING;
  if (standing.status !== "active")
    return waits("Waiting for its issue VM runner to activate", "runner_inactive");
  if (standing.lastSeenAt === null || standing.lastSeenAt <= now - RUNNER_ONLINE_MS)
    return waits("Waiting for its issue VM runner to come online", "runner_offline");
  return null;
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
      if (yield* requestIssueVmAsleepSteps(q, { itemId: vm.itemId, now }))
        journal(`issue_vm_sleep_requested vm=${vm.id} item=${vm.itemId} state=${itemState}`);
    } else if (itemState !== "queued" && vm.want === "asleep")
      yield* requestIssueVmAwakeSteps(q, { ...vm, now });
  }
}

export type IssueVmDrivers = Partial<Record<IssueVmProvider, IssueVmDriver>>;

export function enabledIssueVmProviders(drivers: IssueVmDrivers, home: string, sizes?: VmSizes) {
  return (Object.keys(drivers) as IssueVmProvider[]).filter((provider) => {
    if (provider === "host") return true;
    if (drivers[provider]?.onlyAdminServers) return false; // Invariant: An admin sets up and prices its server first.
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
  const overtime = createIssueVmOvertime(store, options);
  let stopping: Promise<void> | undefined;
  const sweep = async () => {
    if (stopping) return;
    await deleter.claim();
    await store.transaction((q) =>
      followIssueVmItemsSteps(q, now(), options.onPhase, options.canPlace),
    );
    if (stopping) return;
    await overtime.sweep();
    if (stopping) return;
    await Promise.all([lifecycle.sweep(), deleter.sweep()]);
    if (stopping) return;
    const { onPhase } = options;
    if (onPhase) {
      const failed = await store.run(undeletedFailedIssueVmsSteps);
      for (const vm of failed)
        await store.transaction((q) => tellIssueVmPhaseSteps(q, onPhase, vm, now()));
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
