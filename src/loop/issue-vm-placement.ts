import { itemAgentSteps, itemAgentWaitSteps } from "./workspace-agent";
import { loadSettings, type AgentProfile, type AgentProfiles } from "../config";
import type { AgentSignInNeed, RepositoryBinding } from "../core";
import {
  dropSchedulerAdmissionSteps,
  getRunSteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  itemQuestionStatusSteps,
  latestItemIssueVmSteps,
  missingModelOptions,
  modelsNotProbedReason,
  needsProviderRoute,
  parkLeasedJobSteps,
  runnerVerdictsMissing,
  runnerVerdictsOnly,
  setIssueVmProbesSteps,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
  type Db,
  type Job,
  type ProbeProfile,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { replaceOldIssueVmSteps } from "../issue-vm";
import type { RepositoryConfig } from "../repository-config";
import type { IssueVmPlacement } from "../scheduler";
import { reportIssueVmPhaseSteps } from "./issue-vm-progress";
import { missingAgentAccountSteps } from "./item-reads";
import { missingModelReason } from "./runner-wait";
import { settleItemAwake, type RunnerWaitState } from "./runner-waits";

type Settings = ReturnType<typeof loadSettings>;
type Options = RunnerWaitState["options"];

// Why: Paws can't use a routing rule's agent before the VM's runner has checked it, so the VM checks it too.
export type AdmissionProfiles = AgentProfiles & { refusedRoute?: AgentProfile };

export type IssueVmPlacementState = {
  readonly store: RunnerWaitState["store"];
  readonly options: Options;
  readonly repositoryAdmissions: Map<
    string,
    {
      version: number;
      repository: RepositoryBinding | null;
      file?: RepositoryConfig;
      expires: number;
    }
  >;
  readonly now: () => number;
  readonly admissionProfilesSteps: (
    q: Q,
    item: WorkItemRecord,
    onBlocked?: (reason: string) => void,
  ) => Steps<AdmissionProfiles | undefined>;
  readonly readRepositoryAdmission: (item: WorkItemRecord) => Promise<void>;
  readonly noteRunnerSetup: (
    itemIds: readonly string[],
    missingAccounts: ReadonlyMap<string, AgentSignInNeed>,
  ) => Promise<void>;
};

export async function prepareIssueVm(
  state: IssueVmPlacementState,
  item: WorkItemRecord,
  issueVm: NonNullable<Options["issueVm"]>,
) {
  if (state.repositoryAdmissions.get(item.id)?.version !== item.version)
    await state.readRepositoryAdmission(item);
  const now = state.now();
  const prepared = await state.store.transaction(function* (q: Q) {
    if (!hasLiveIssueVm(yield* latestItemIssueVmSteps(q, item.id))) {
      const profiles = yield* state.admissionProfilesSteps(q, item);
      if (!profiles) return null;
      const missing = yield* missingAgentAccountSteps(q, item.id, profiles);
      if (missing) return (yield* issueVm(q, item.id, now, { create: false })) && missing;
    }
    return yield* placeAndReportIssueVmSteps(state, q, item.id);
  });
  if (prepared && "reason" in prepared) {
    await noteMissingAccount(state, item.id, prepared);
    return false;
  }
  return prepared;
}

/* Invariant: Queued work that waits for its VM keeps its state and its job. Only its place among the started work is
 * given back, so the scheduler starts it again once the VM can take it. False when a run already began.
 */
export async function waitForIssueVm(
  store: Db,
  item: WorkItemRecord,
  job: Job,
  now: number,
): Promise<boolean> {
  return store.transaction(function* (q) {
    const current = yield* getWorkItemSteps(q, item.id, true);
    if (current?.state !== "queued" || current.cancelRequested) return false;
    const run = current.currentRunId && (yield* getRunSteps(q, current.currentRunId));
    if (run && (run.status === "active" || run.status === "provisioning")) return false;
    const { payload, attempts } = job;
    if (yield* parkLeasedJobSteps(q, job, { runAt: now, payload, attempts: attempts - 1, now }))
      yield* dropSchedulerAdmissionSteps(q, item.id);
    return true;
  });
}

async function noteMissingAccount(
  state: IssueVmPlacementState,
  itemId: string,
  missing: AgentSignInNeed,
) {
  await settleItemAwake(state, itemId);
  await state.noteRunnerSetup([itemId], new Map([[itemId, missing]]));
}

export function* placeAndReportIssueVmSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
  options?: { create?: boolean },
): Steps<IssueVmPlacement | null> {
  const now = state.now();
  const item = yield* getWorkItemSteps(q, itemId);
  if (yield* itemAgentWaitSteps(q, itemId)) return null;
  let profiles: AdmissionProfiles | undefined;
  const vm = yield* latestItemIssueVmSteps(q, itemId);
  if (item && options?.create !== false && !hasLiveIssueVm(vm)) {
    profiles = yield* state.admissionProfilesSteps(q, item);
    // Why: Work that has no agent can't use a VM, and a new one can cost money.
    if (!profiles) return null;
  } else if (item && options?.create !== false && ["queued", "running"].includes(item.state)) {
    const next = yield* state.admissionProfilesSteps(q, item);
    if (next && vm) {
      yield* setIssueVmProbesSteps(q, { id: vm.id, ...issueVmProbes(q, next) });
      yield* replaceOldIssueVmSteps(q, {
        itemId,
        runId: item.currentRunId,
        agents: [next.implementer.agent, next.reviewer.agent],
        runner: state.options.issueVmRunner?.() ?? null,
        now,
      });
    }
  }
  const placement = yield* state.options.issueVm!(q, itemId, now, {
    ...(profiles && issueVmProbes(q, profiles)),
    ...options,
    ...(item?.brief?.issueVmIntake
      ? { repository: state.repositoryAdmissions.get(itemId)?.repository ?? null }
      : {}),
  });
  if (placement && options?.create !== false)
    yield* reportIssueVmPhaseSteps(q, itemId, now, "wait" in placement ? placement.wait : null);
  return placement;
}

const probeProfile = ({ agent, model, effort }: AgentProfile): ProbeProfile => ({
  agent,
  model,
  ...(effort === undefined ? {} : { effort }),
});

const issueVmProbes = (q: Q, { implementer, reviewer, refusedRoute }: AdmissionProfiles) => ({
  probeAgent: implementer.agent,
  // Why: A runner lists only the agent's own models, so a probe has nothing to say about a provider's.
  probeProfiles: [implementer, reviewer, ...(refusedRoute ? [refusedRoute] : [])]
    .filter((profile) => !needsProviderRoute(q, profile))
    .map(probeProfile),
});

export function* itemRunnersSteps(
  state: Pick<IssueVmPlacementState, "admissionProfilesSteps" | "now" | "repositoryAdmissions">,
  q: Q,
  itemId: string,
  itemRunners: NonNullable<Options["itemRunners"]>,
  config: Settings | null,
  modelVerdicts: Map<string, ItemRunnerVerdicts>,
): Steps<ItemRunnerVerdictsOutcome> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item || item.cancelRequested) return { missing: "discard" };
  if (!config) return { missing: "settings_unavailable" };
  const agentDetail = yield* itemAgentWaitSteps(q, itemId);
  if (agentDetail) return { missing: "profile_missing", agentDetail };
  if (item.brief?.issueVmIntake) return { missing: "vm_intake" };
  let blockedProfile: string | undefined;
  const profiles = yield* state.admissionProfilesSteps(q, item, (reason) => {
    blockedProfile = reason;
  });
  if (blockedProfile) return { missing: "profile_missing", agentDetail: blockedProfile };
  if (!profiles)
    return state.repositoryAdmissions.get(itemId)?.version === item.version ||
      item.state !== "queued"
      ? { missing: "profile_missing" }
      : { missing: "admission_pending", read: "repository" };
  const { implementer: profile, reviewer } = profiles;
  const repository = state.repositoryAdmissions.get(itemId)?.repository ?? undefined;
  const now = state.now();
  const outcome = yield* itemRunners(q, itemId, profile, now, repository);
  const verdicts = runnerVerdictsOnly(outcome);
  if (!verdicts) return runnerVerdictsMissing(outcome)!;
  if (
    item.state === "queued" &&
    reviewer &&
    !needsProviderRoute(q, reviewer) &&
    (reviewer.agent !== profile.agent || needsProviderRoute(q, profile))
  ) {
    const vm = yield* latestItemIssueVmSteps(q, itemId);
    if (
      vm?.state === "awake" &&
      verdicts.runners.some((r) => r.id === vm.runnerId && r.rejection === null)
    ) {
      const review = runnerVerdictsOnly(
        yield* itemRunners(q, itemId, { ...reviewer, role: "reviewer" }, now, repository),
      );
      const own = review?.runners.find((r) => r.id === vm.runnerId);
      if (review && own?.rejection === modelsNotProbedReason(reviewer.agent))
        return { ...review, runners: [own] };
    }
  }
  if (profile.model) {
    const status = yield* itemQuestionStatusSteps(
      q,
      item.id,
      missingModelReason("implementer", profile.agent, profile.model),
    );
    if (!status && missingModelOptions(verdicts.runners)) modelVerdicts.set(itemId, verdicts);
  }
  return verdicts;
}

export function* ownerHasRunnerSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
): Steps<boolean | "no-agent-account" | AgentSignInNeed | null> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item) return null;
  if (yield* itemAgentWaitSteps(q, itemId)) {
    const choice = yield* itemAgentSteps(q, itemId);
    return choice?.reason && choice.gone
      ? { reason: "no-agent-account", agent: choice.gone.agent }
      : null;
  }
  if (state.options.issueVm && hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId)))
    return true;
  const profiles = yield* state.admissionProfilesSteps(q, item);
  if (!profiles) return null;
  if (state.options.issueVm) {
    const missing = yield* missingAgentAccountSteps(q, itemId, profiles);
    if (missing) return missing;
  }
  const readiness = state.options.ownerHasRunner?.(q, itemId, profiles.implementer, state.now());
  return readiness ? yield* readiness : null;
}
