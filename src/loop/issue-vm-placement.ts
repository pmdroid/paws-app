import { itemAgentSteps, itemAgentWaitSteps } from "./workspace-agent";
import { loadSettings, type AgentProfiles } from "../config";
import { isResponseTaskMode, type RepositoryBinding } from "../core";
import {
  getTaskModeSteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  itemQuestionStatusSteps,
  latestItemIssueVmSteps,
  missingModelOptions,
  modelsNotProbedReason,
  pendingRestartHandoffSteps,
  pluginAgentLabel,
  runnerVerdictsMissing,
  runnerVerdictsOnly,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
  type ProbeProfile,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { RepositoryConfig } from "../repository-config";
import type { IssueVmPlacement } from "../scheduler";
import { reportIssueVmPhaseSteps } from "./issue-vm-progress";
import { missingAgentAccountSteps, type MissingAgentAccount } from "./item-reads";
import { missingModelReason } from "./runner-wait";
import { settleItemAwake, type RunnerWaitState } from "./runner-waits";

type Settings = ReturnType<typeof loadSettings>;
type Options = RunnerWaitState["options"];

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
    config: Settings,
    onBlocked?: (reason: string) => void,
  ) => Steps<AgentProfiles | undefined>;
  readonly readRepositoryAdmission: (item: WorkItemRecord) => Promise<void>;
  readonly noteRunnerSetup: (
    itemIds: readonly string[],
    config: Settings,
    missingAccounts: ReadonlyMap<string, MissingAgentAccount>,
    handoff?: string,
  ) => Promise<void>;
};

export async function prepareIssueVm(
  state: IssueVmPlacementState,
  item: WorkItemRecord,
  issueVm: NonNullable<Options["issueVm"]>,
) {
  const config = loadSettings(state.options.pawsRoot);
  if (
    (state.options.readRepositoryConfig || item.brief?.issueVmIntake) &&
    state.repositoryAdmissions.get(item.id)?.version !== item.version
  )
    await state.readRepositoryAdmission(item);
  const now = state.now();
  const prepared = await state.store.transaction(function* (q: Q) {
    if (!hasLiveIssueVm(yield* latestItemIssueVmSteps(q, item.id))) {
      const profiles = yield* state.admissionProfilesSteps(q, item, config);
      if (!profiles) return null;
      const missing = yield* missingAgentAccountSteps(q, item.id, profiles);
      if (missing) return (yield* issueVm(q, item.id, now, { create: false })) && missing;
    }
    return yield* placeAndReportIssueVmSteps(state, q, item.id);
  });
  if (prepared && "reason" in prepared) {
    await noteMissingAccount(state, item.id, config, prepared);
    return false;
  }
  return prepared;
}

async function noteMissingAccount(
  state: IssueVmPlacementState,
  itemId: string,
  config: Settings,
  missing: MissingAgentAccount,
  handoff?: string,
) {
  await settleItemAwake(state, itemId);
  await state.noteRunnerSetup([itemId], config, new Map([[itemId, missing]]), handoff);
}

/* Why: A question starts with only its implementer signed in, and its live VM skips the usual
 * account check. Work that turns into code is therefore checked here.
 */
export async function heldForCodeAccounts(
  state: IssueVmPlacementState,
  item: WorkItemRecord,
  handoff?: string,
): Promise<boolean> {
  const config = loadSettings(state.options.pawsRoot);
  const missing = await state.store.transaction(function* (q: Q) {
    if (yield* itemAgentWaitSteps(q, item.id)) return "unavailable";
    const profiles = yield* state.admissionProfilesSteps(q, item, config);
    return profiles ? yield* missingAgentAccountSteps(q, item.id, profiles) : null;
  });
  if (missing === "unavailable") return true;
  if (missing) await noteMissingAccount(state, item.id, config, missing, handoff);
  return missing !== null;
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
  const profiles =
    item && options?.create !== false && !hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId))
      ? yield* state.admissionProfilesSteps(q, item, loadSettings(state.options.pawsRoot))
      : null;
  const placement = yield* state.options.issueVm!(q, itemId, now, {
    probeAgent: profiles?.implementer.agent,
    probeProfiles: profiles ? yield* probeProfilesSteps(state, q, itemId, profiles) : undefined,
    ...options,
    ...(item?.brief?.issueVmIntake
      ? { repository: state.repositoryAdmissions.get(itemId)?.repository ?? null }
      : {}),
  });
  if (placement && options?.create !== false)
    yield* reportIssueVmPhaseSteps(q, itemId, now, "wait" in placement ? placement.wait : null);
  return placement;
}

/* Why: Until the item's VM has a runner, no runner can confirm the repository's profiles and the
 * defaults stand in for them. The VM therefore probes for both, the repository's profile first.
 */
function* probeProfilesSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
  profiles: AgentProfiles,
): Steps<ProbeProfile[]> {
  const file = state.repositoryAdmissions.get(itemId)?.file;
  const asked = file?.error === undefined ? file?.agents : undefined;
  const { recoveryAgent } = yield* pendingRestartHandoffSteps(q, itemId);
  return [
    recoveryAgent ? undefined : asked?.implementer,
    profiles.implementer,
    asked?.reviewer,
    profiles.reviewer,
  ]
    .filter((profile) => profile !== undefined)
    .map(({ agent, model, effort }) => ({
      agent,
      model,
      ...(effort === undefined ? {} : { effort }),
    }));
}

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
  const profiles = yield* state.admissionProfilesSteps(q, item, config, (reason) => {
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
  if (item.state === "queued" && reviewer && reviewer.agent !== profile.agent) {
    const vm = yield* latestItemIssueVmSteps(q, itemId);
    if (
      vm?.state === "awake" &&
      verdicts.runners.some((r) => r.id === vm.runnerId && r.rejection === null) &&
      !isResponseTaskMode(yield* getTaskModeSteps(q, itemId))
    ) {
      const review = runnerVerdictsOnly(
        yield* itemRunners(q, itemId, { ...reviewer, role: "reviewer" }, now, repository),
      );
      const own = review?.runners.find((r) => r.id === vm.runnerId);
      if (review && own?.rejection === modelsNotProbedReason(reviewer.agent))
        return { ...review, runners: [own] };
    }
  }
  const agentLabel = pluginAgentLabel(q, verdicts.agent);
  if (agentLabel !== undefined) verdicts.agentLabel = agentLabel;
  if (profile.model) {
    const status = yield* itemQuestionStatusSteps(
      q,
      item.id,
      missingModelReason("implementer", profile.agent, profile.model),
    );
    if (status === "open" || status === "queued") verdicts.awaitingModelAnswer = true;
    if (verdicts.awaitingModelAnswer || (!status && missingModelOptions(verdicts.runners)))
      modelVerdicts.set(itemId, verdicts);
  }
  return verdicts;
}

export function* ownerHasRunnerSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
  config: Settings,
): Steps<boolean | "no-agent-account" | MissingAgentAccount | null> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item) return null;
  if (yield* itemAgentWaitSteps(q, itemId)) {
    const choice = yield* itemAgentSteps(q, itemId);
    return choice?.profile === null && choice.retired
      ? { reason: "no-agent-account", agent: "grok" }
      : null;
  }
  if (state.options.issueVm && hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId)))
    return true;
  const profiles = yield* state.admissionProfilesSteps(q, item, config);
  if (!profiles) return null;
  if (state.options.issueVm) {
    const missing = yield* missingAgentAccountSteps(q, itemId, profiles);
    if (missing) return missing;
  }
  const readiness = state.options.ownerHasRunner?.(
    q,
    itemId,
    profiles.implementer.agent,
    state.now(),
  );
  return readiness ? yield* readiness : null;
}
