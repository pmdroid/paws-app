import { loadSettings, resolveAgentProfiles, type AgentProfiles } from "../config";
import type { RepositoryBinding } from "../core";
import {
  afterCommit,
  getLinearSessionSteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  itemQuestionStatusSteps,
  latestItemIssueVmSteps,
  missingModelOptions,
  releaseIssueVmSteps,
  workspaceForOrganizationSteps,
  workspaceMemberSteps,
  workspaceUserIdForLinearUserSteps,
  type ItemRunnerVerdicts,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { issueVmAllowanceSteps } from "../issue-vm";
import { journal, journalCaught } from "../journal";
import { LinearIntakeRefusedError } from "../linear";
import type { RepositoryConfig } from "../repository-config";
import { itemOwnerScopeSteps } from "../runner-placement";
import type { IssueVmPlacement } from "../scheduler";
import { reportIssueVmPhaseSteps } from "./issue-vm-progress";
import {
  keptAdmissionLabelsSteps,
  missingAgentAccountSteps,
  type MissingAgentAccount,
} from "./item-reads";
import { missingModelReason } from "./runner-wait";
import { ownerRunnerInsteadSteps, settleItemAwake, type RunnerWaitState } from "./runner-waits";
import { helperProfile } from "./task-classifier";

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
  readonly hasAdmissionPresets: (config: Settings) => boolean;
  readonly readRepositoryAdmission: (item: WorkItemRecord) => Promise<void>;
  readonly noteRunnerSetup: (
    itemIds: readonly string[],
    config: Settings,
    missingAccounts: ReadonlyMap<string, MissingAgentAccount>,
  ) => Promise<void>;
};

export async function needsIssueVmForIntake(state: IssueVmPlacementState, sessionId: string) {
  const preview = state.options.intakePlacement?.previewSteps;
  if (!preview) return false;
  const profile = helperProfile(
    resolveAgentProfiles(loadSettings(state.options.pawsRoot)).implementer,
  );
  return state.store.run(function* (q: Q) {
    const session = yield* getLinearSessionSteps(q, sessionId);
    if (!session?.organizationId) return false;
    const workspace = yield* workspaceForOrganizationSteps(q, session.organizationId);
    const actor =
      (state.options.linearIntakeActor
        ? yield* state.options.linearIntakeActor(q, sessionId)
        : undefined) ?? session.creatorId;
    const memberUserId = actor ? yield* workspaceUserIdForLinearUserSteps(q, actor) : null;
    if (!workspace || !memberUserId) return false;
    let waiting = false;
    const candidates = yield* preview(q, {
      sessionId,
      purpose: "helper",
      role: "implementer",
      profile,
      onRejected({ code, until }) {
        waiting ||=
          code === "no_free_capacity" ||
          code === "account_concurrency_limit" ||
          code === "upgrading" ||
          until !== undefined;
      },
    });
    if (candidates.length || waiting) return false;
    if (
      state.options.issueVm &&
      state.options.issueVmProvidersAvailable?.() !== false &&
      (yield* issueVmAllowanceSteps(q, {
        workspaceId: workspace.id,
        memberUserId,
        at: state.now(),
      })) > 0
    )
      return true;
    throw new LinearIntakeRefusedError(
      "You have no runner Paws can use, and issue VMs are off for you. Pair a runner or ask an admin to enable issue VMs.",
      { response: true },
    );
  });
}

export async function prepareIssueVm(
  state: IssueVmPlacementState,
  item: WorkItemRecord,
  issueVm: NonNullable<Options["issueVm"]>,
  ownFirst = false,
) {
  const config = loadSettings(state.options.pawsRoot);
  if (
    ((state.options.readRepositoryConfig || item.brief?.issueVmIntake) &&
      state.repositoryAdmissions.get(item.id)?.version !== item.version) ||
    (state.hasAdmissionPresets(config) &&
      !(await state.store.run((q) => keptAdmissionLabelsSteps(q, item))))
  )
    await state.readRepositoryAdmission(item);
  const now = state.now();
  if (ownFirst && item.brief?.issueVmIntake)
    await state.store.transaction((q) => ownerRunnerInsteadSteps(state, q, item.id));
  if (ownFirst && (await ownRunnerFree(state, item, config, now))) return null;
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

async function ownRunnerFree(
  state: IssueVmPlacementState,
  item: WorkItemRecord,
  config: Settings,
  now: number,
): Promise<boolean> {
  const check = state.options.ownRunnerFree;
  if (!check) return false;
  return state.store
    .run(function* (q: Q) {
      if (hasLiveIssueVm(yield* latestItemIssueVmSteps(q, item.id))) return false;
      const profiles = yield* state.admissionProfilesSteps(q, item, config);
      return profiles ? yield* check(q, item.id, profiles.implementer, now) : false;
    })
    .catch((error: unknown) => {
      journalCaught(error, "orchestrator.ownRunnerFree", item.id, undefined, state.options.journal);
      return false;
    });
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
): Steps<ItemRunnerVerdicts | null> {
  const item = yield* getWorkItemSteps(q, itemId);
  if (!item || !config) return null;
  if (
    item.brief?.issueVmIntake &&
    !(yield* issueVmsOffReleaseSteps(state, q, item)) &&
    !(yield* ownerRunnerInsteadSteps(state, q, itemId))
  )
    return null;
  const profile = (yield* state.admissionProfilesSteps(q, item, config))?.implementer;
  if (!profile) return null;
  const verdicts = yield* itemRunners(
    q,
    itemId,
    profile,
    state.now(),
    state.repositoryAdmissions.get(itemId)?.repository ?? undefined,
  );
  if (profile.model && verdicts) {
    const status = yield* itemQuestionStatusSteps(
      q,
      item.id,
      missingModelReason("implementer", profile.agent, profile.model),
    );
    if (status === "open" || status === "queued") verdicts.awaitingModelAnswer = true;
    if (verdicts.awaitingModelAnswer || (!status && missingModelOptions(verdicts.runners)))
      modelVerdicts.set(itemId, verdicts);
  }
  if (!verdicts || !state.options.issueVm) return verdicts;
  const scope = yield* itemOwnerScopeSteps(q, itemId);
  if (!scope) return verdicts;
  const vmOwner = { workspaceId: scope.workspaceId, memberUserId: scope.ownerUserId };
  if ((yield* issueVmAllowanceSteps(q, { ...vmOwner, at: state.now() })) !== 0) return verdicts;
  if (!verdicts.noOwnRunner) return { ...verdicts, issueVmsOff: true };
  const member = yield* workspaceMemberSteps(q, scope.workspaceId, scope.ownerUserId);
  const text = `No runner can take this issue: ${member?.name ?? "Its owner"} has no runner and issue VMs are off.`;
  return { ...verdicts, issueVmsOff: true, runnerHold: { text } };
}

function* issueVmsOffReleaseSteps(
  state: IssueVmPlacementState,
  q: Q,
  item: WorkItemRecord,
): Steps<boolean> {
  if (state.options.issueVm && state.options.issueVmProvidersAvailable?.() !== false) {
    const scope = yield* itemOwnerScopeSteps(q, item.id);
    if (!scope) return false;
    const owner = { workspaceId: scope.workspaceId, memberUserId: scope.ownerUserId };
    if ((yield* issueVmAllowanceSteps(q, { ...owner, at: state.now() })) !== 0) return false;
  }
  const vm = yield* latestItemIssueVmSteps(q, item.id);
  if (!hasLiveIssueVm(vm)) return true;
  if (item.state !== "queued") return false;
  if (!(yield* releaseIssueVmSteps(q, { id: vm!.id, now: state.now() }))) return false;
  afterCommit(q, () => journal(`issue_vm_released vm=${vm!.id} item=${item.id}`));
  return true;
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
