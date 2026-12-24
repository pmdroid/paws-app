import { loadSettings, type AgentProfiles } from "../config";
import type { RepositoryBinding } from "../core";
import {
  getWorkItemSteps,
  hasLiveIssueVm,
  itemQuestionStatusSteps,
  latestItemIssueVmSteps,
  missingModelOptions,
  runnerVerdictsMissing,
  runnerVerdictsOnly,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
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
  ) => Steps<AgentProfiles | undefined>;
  readonly readRepositoryAdmission: (item: WorkItemRecord) => Promise<void>;
  readonly noteRunnerSetup: (
    itemIds: readonly string[],
    config: Settings,
    missingAccounts: ReadonlyMap<string, MissingAgentAccount>,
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
    await settleItemAwake(state, item.id);
    await state.noteRunnerSetup([item.id], config, new Map([[item.id, prepared]]));
    return false;
  }
  return prepared;
}

export function* placeAndReportIssueVmSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
  options?: { create?: boolean },
): Steps<IssueVmPlacement | null> {
  const now = state.now();
  const item = yield* getWorkItemSteps(q, itemId);
  const probeAgent =
    item && options?.create !== false && !hasLiveIssueVm(yield* latestItemIssueVmSteps(q, itemId))
      ? (yield* state.admissionProfilesSteps(q, item, loadSettings(state.options.pawsRoot)))
          ?.implementer.agent
      : undefined;
  const placement = yield* state.options.issueVm!(q, itemId, now, {
    probeAgent,
    ...options,
    ...(item?.brief?.issueVmIntake
      ? { repository: state.repositoryAdmissions.get(itemId)?.repository ?? null }
      : {}),
  });
  if (placement && options?.create !== false)
    yield* reportIssueVmPhaseSteps(q, itemId, now, "wait" in placement ? placement.wait : null);
  return placement;
}

export function* itemRunnersSteps(
  state: IssueVmPlacementState,
  q: Q,
  itemId: string,
  itemRunners: NonNullable<Options["itemRunners"]>,
  config: Settings | null,
  modelVerdicts: Map<string, ItemRunnerVerdicts>,
): Steps<ItemRunnerVerdictsOutcome> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item || item.cancelRequested) return { missing: "discard" };
  if (!config) return { missing: "settings_unavailable" };
  if (item.brief?.issueVmIntake) return { missing: "vm_intake" };
  const profile = (yield* state.admissionProfilesSteps(q, item, config))?.implementer;
  if (!profile)
    return state.repositoryAdmissions.get(itemId)?.version === item.version ||
      item.state !== "queued"
      ? { missing: "profile_missing" }
      : { missing: "admission_pending", read: "repository" };
  const outcome = yield* itemRunners(
    q,
    itemId,
    profile,
    state.now(),
    state.repositoryAdmissions.get(itemId)?.repository ?? undefined,
  );
  const verdicts = runnerVerdictsOnly(outcome);
  if (!verdicts) return runnerVerdictsMissing(outcome)!;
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
