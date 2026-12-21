import {
  agentCredentialCiphertextSteps,
  credentialSavedAfterSteps,
  chargeRunnerAgentSteps,
  enqueueJobSteps,
  commandAccountSteps,
  connectedRepositorySteps,
  delegatedLinearUserIdSteps,
  dropCatalogModelSteps,
  findingGroupingAdminsSteps,
  finishRunnerExecutionUsageSteps,
  getLinearSessionAccessSteps,
  getLinearSessionSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  insertRunnerExecutionUsageSteps,
  issueVmRunnersSteps,
  hasLiveIssueVm,
  latestItemIssueVmSteps,
  itemOwnerScopeRowSteps,
  itemOwnerUserIdSteps,
  lastSuccessfulImplementationSteps,
  linearSessionInstallationSteps,
  pinnedSlotsReservedSteps,
  quotaRecheckAtSteps,
  recordAccountObservationSteps,
  runnerExecutionHistorySteps,
  runnerCpuPercentSteps,
  runnerExecutionReceiptSteps,
  runnerHasCapacitySteps,
  runnerHelperAvailabilitySteps,
  runnerIdentitySteps,
  runnerOccupancySteps,
  runnerPlacementPolicySteps,
  runnerSlotsHeldBetweenCommandsSteps,
  schedulerRunnerSlotsSteps,
  sessionRepositoriesAllowedSteps,
  setRunnerAgentCooldownSteps,
  setSchedulerRunnerSlotSteps,
  settleRunnerAgentSteps,
  syncSteps,
  workspaceForOrganizationSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceSessionIdsSteps,
  workspaceUserIdForLinearUserSteps,
  type AccountObservation,
  type Db,
  type PlacementRefusalCode,
  type Q,
  type RunnerVerdictsMissing,
  type Steps,
  lockAgentAccountSteps,
} from "../db";
import type { RunnerCodingAgent } from "../runner-protocol";
import type {
  EligibleRunner,
  PlacementAccount,
  PlacementDisposition,
  PlacementReason,
  PlacementRefusal,
  PlacementRequest,
  RunnerPlacement,
} from "./index";
import {
  eligibleReasonText,
  eligibleRefusalCode,
  eligibleRunnersSteps,
  itemRepositoryRefusalsSteps,
  runnerSetupNeedSteps,
  RUNNER_ONLINE_MS,
  startedItemScopeSteps,
} from "./eligible";
import { BINDING_REASON_TEXT, classifyAgentFailure } from "./account-health";
import {
  accountRefusalCode,
  repositoryRejectionSteps,
  modelRefusalSteps,
  resolveRunnerAccountSteps,
  type AccountFit,
  type AccountRefusal,
} from "./fit";

/** Receipt outcomes whose first `finished()` call returned `retryable: true`. */
const UNUSABLE_PIN = new Set([
  BINDING_REASON_TEXT.removed,
  BINDING_REASON_TEXT.revoked,
  BINDING_REASON_TEXT.disabled,
  BINDING_REASON_TEXT["auth-required"],
]);

const RETRYABLE_OUTCOMES = new Set([
  "heartbeat_lost",
  "auth_required",
  "quota_exhausted",
  "model_conflict",
]);

/**
 * The runner placement chose is no longer the one it admitted: the runner restarted, re-reported
 * its agents, another placement on it started first, or the admission expired. The work was not
 * assigned, so placing it again is safe.
 */
export class PlacementRaceError extends Error {
  override readonly name = "PlacementRaceError";
}

/** How long a continuing task waits for the busy runner that holds its agent session. */
const PINNED_ELSEWHERE = "run pinned to another online runner";
const ISSUE_VM_ELSEWHERE = "the item runs only in its own issue VM";
const ISSUE_VM_TAKEN = "the issue VM of another item";
export const SESSION_GRACE_MS = 2 * 60_000;
/** How far back finished executions count toward a runner's recent load. */
export const LOAD_HISTORY_MS = 6 * 60 * 60_000;
/** Finished work loses half its weight in recent load every hour. */
export const LOAD_HALF_LIFE_MS = 60 * 60_000;
const CPU_SATURATED_PERCENT = 85;
const CPU_REPORT_MAX_AGE_MS = 2 * 60_000;

/** Placement authority cannot currently authorize this task. */
export class PlacementUnavailableError extends Error {
  constructor(
    message: string,
    readonly missing: RunnerVerdictsMissing = { missing: "unreported" },
  ) {
    super(message);
  }
}

type SessionWait = { runnerId: string; since: number; seen: number };
// Admission previews and execution must observe the same session grace period.
const sessionWaitsByDatabase = new WeakMap<Db, Map<string, SessionWait>>();

type StartedScope = { workspaceId: string; teamId: string; ownerUserId: string };

export type PlacementPrecomputed = {
  eligible: readonly EligibleRunner[];
  repositoryRefusals: ReadonlyMap<string, string | null>;
  accountFits: ReadonlyMap<string, AccountFit | AccountRefusal>;
};

type PlacementOptions = {
  store: Db;
  apiKeySteps?: (q: Q, accountId: string) => Steps<boolean>;
  sessionActorSteps?: (q: Q, sessionId: string) => Steps<string | undefined>;
  now?: () => number;
};

function createRunnerPlacementInternal(options: PlacementOptions) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const admissions = new Map<
    string,
    {
      request: PlacementRequest;
      account?: PlacementAccount;
      scope: string;
      policy: string;
      reason: PlacementReason | null;
      expiresAt: number;
    }
  >();
  // Per item: since when placement has held a task for its busy session runner.
  const sessionWaits = sessionWaitsByDatabase.get(store) ?? new Map<string, SessionWait>();
  sessionWaitsByDatabase.set(store, sessionWaits);
  function admissionKey(
    runnerId: string,
    input: Pick<PlacementRequest, "itemId" | "sessionId" | "purpose" | "role">,
    bindingId: string | null,
  ) {
    return JSON.stringify([
      runnerId,
      bindingId,
      input.itemId ?? null,
      input.sessionId ?? null,
      input.purpose,
      input.role,
    ]);
  }
  function* policySteps(q: Q, id: string, agent?: string) {
    return JSON.stringify(yield* runnerPlacementPolicySteps(q, id, agent));
  }
  function* scopeSteps(q: Q, input: PlacementRequest) {
    const item = input.itemId ? yield* getWorkItemSteps(q, input.itemId) : null;
    if (input.itemId && (!item || item.cancelRequested))
      throw new PlacementUnavailableError("Runner task is unavailable", { missing: "discard" });
    const sessionId = input.sessionId ?? item?.sessionKey ?? null;
    const session = sessionId ? yield* getLinearSessionSteps(q, sessionId) : null;
    const unavailable = (missing: RunnerVerdictsMissing) =>
      new PlacementUnavailableError("Runner session authority is unavailable", missing);
    if (!session && !sessionId && item && !input.findingGroups) {
      // Work started in Paws has no Linear session: its start record names the workspace and
      // the person who started it, and it runs only where that person's work may run.
      const row = yield* itemOwnerScopeRowSteps(q, item.id);
      if (row?.startedBy) {
        const started = yield* startedItemScopeSteps(q, {
          itemId: item.id,
          workspaceId: row.workspaceId,
          ownerUserId: row.ownerUserId ?? row.startedBy,
        });
        if ("missing" in started)
          throw new PlacementUnavailableError("Runner workspace is unavailable", started);
        return {
          item,
          session: null,
          workspace: { id: started.workspaceId },
          repository: (yield* getWorkItemRepositorySteps(q, item.id)) ?? input.repository ?? null,
          issueId: item.id,
          ownership: null,
          placement: { ownerUserId: started.ownerUserId },
          started,
        };
      }
    }
    if (!session) throw unavailable({ missing: "session_missing" });
    if (session.stoppedAt !== null && !(input.findingGroups && input.purpose === "helper"))
      throw unavailable({ missing: "discard" });
    if (!session.organizationId) throw unavailable({ missing: "workspace_missing" });
    const access = yield* getLinearSessionAccessSteps(q, session.sessionId);
    if (access === "team_removed") throw unavailable({ missing: "team_missing" });
    if (access !== "allowed")
      throw unavailable({
        missing: "access_pending",
        access: "workspace",
        ...(access === "revoked" ? { denied: true as const } : {}),
      });
    if (input.sessionId && item && item.sessionKey !== input.sessionId)
      throw new PlacementUnavailableError("Runner task session changed", {
        missing: "authority_changed",
      });
    const found = yield* workspaceForOrganizationSteps(q, session.organizationId);
    if (!found)
      throw new PlacementUnavailableError("Runner workspace is unavailable", {
        missing: "workspace_missing",
      });
    const workspace = { id: found.id };
    const repository =
      (item ? yield* getWorkItemRepositorySteps(q, item.id) : null) ?? input.repository ?? null;
    const issueId =
      item?.linearIssueId ?? session.issueId ?? (input.findingGroups ? session.sessionId : null);
    if (!issueId)
      throw new PlacementUnavailableError("Runner issue authority is unavailable", {
        missing: "issue_missing",
      });
    const placement = item ? { ownerUserId: yield* itemOwnerUserIdSteps(q, item.id) } : null;
    const ownership = item
      ? yield* delegatedLinearUserIdSteps(q, item.id)
      : ((options.sessionActorSteps
          ? yield* options.sessionActorSteps(q, session.sessionId)
          : undefined) ?? session.creatorId);
    return {
      item,
      session: session as typeof session | null,
      workspace,
      repository,
      issueId,
      ownership,
      placement,
      started: null as StartedScope | null,
    };
  }
  type Scope = ReturnType<typeof scopeSteps> extends Steps<infer T> ? T : never;
  function* authoritySteps(q: Q, current: Scope) {
    const item = current.item;
    return JSON.stringify({
      item: item
        ? {
            id: item.id,
            delegationId: item.delegationId,
            issueId: item.linearIssueId,
            sessionId: item.sessionKey,
            currentRunId: item.currentRunId,
            version: item.version,
            cancelRequested: item.cancelRequested,
            ownerUserId: current.placement?.ownerUserId ?? null,
          }
        : null,
      session: current.session,
      workspace: current.workspace,
      repository: current.repository,
      issueId: current.issueId,
      ownership: current.ownership,
      installation: current.session
        ? yield* linearSessionInstallationSteps(q, current.session.sessionId)
        : null,
      started: current.started,
    });
  }
  /**
   * Load per runner, both as a share of its slots. `current` counts leased work, helpers, slots
   * held between commands, and the caller's unassigned reservations. `recent` is the busy time of
   * executions that finished within LOAD_HISTORY_MS, decayed by age. `slots` is the runner's
   * slot count.
   */
  function* runnerLoadSteps(
    q: Q,
    runnerIds: readonly string[],
    at: number,
    reserved?: ReadonlyMap<string, number>,
  ) {
    const from = at - LOAD_HISTORY_MS;
    const load = new Map<string, { current: number; recent: number; slots: number }>();
    for (const id of runnerIds) {
      const { capacity, occupied } = yield* runnerOccupancySteps(q, id, at);
      const slots = Math.max(capacity, 1);
      const held = yield* runnerSlotsHeldBetweenCommandsSteps(q, id, at);
      let busy = 0;
      for (const row of yield* runnerExecutionHistorySteps(q, id, from, at))
        busy +=
          Math.max(0, row.endedAt - Math.max(row.startedAt, from)) *
          0.5 ** ((at - row.endedAt) / LOAD_HALF_LIFE_MS);
      load.set(id, {
        current: (occupied + held + (reserved?.get(id) ?? 0)) / slots,
        recent: busy / slots / LOAD_HISTORY_MS,
        slots,
      });
    }
    return load;
  }
  /** Who the work belongs to and where, for `eligibleRunners`. Throws when nobody may run it. */
  function* eligibilitySteps(q: Q, current: Scope) {
    if (!current.session) return yield* startedEligibilitySteps(q, current);
    const teamId = (yield* linearSessionInstallationSteps(q, current.session.sessionId))?.teamId;
    if (!teamId)
      throw new PlacementUnavailableError("Runner issue team is unavailable", {
        missing: "team_missing",
      });
    const repository = current.repository
      ? `${current.repository.owner}/${current.repository.repo}`.toLowerCase()
      : null;
    if (
      repository !== null &&
      !(yield* sessionRepositoriesAllowedSteps(q, [current.session.sessionId], [repository])).has(
        repository,
      )
    )
      throw new PlacementUnavailableError("Runner repository is outside workspace access", {
        missing: "access_pending",
        access: "repository",
      });
    const requester = current.ownership
      ? yield* workspaceUserIdForLinearUserSteps(q, current.ownership)
      : null;
    if (!requester)
      throw new PlacementUnavailableError("Runner requester is not an active workspace member", {
        missing: "owner_missing",
      });
    const member = yield* workspaceMemberSteps(q, current.workspace.id, requester);
    if (!workspaceMemberUsable(member))
      throw new PlacementUnavailableError("Runner requester is not an active workspace member", {
        missing: "access_pending",
        access: "workspace",
        ...(member ? { denied: true as const } : {}),
      });
    return {
      workspaceId: current.workspace.id,
      teamId,
      ownerUserId: current.placement?.ownerUserId ?? requester,
    };
  }
  /**
   * Who work started in Paws belongs to: the person who started it, while they are an active
   * member, on a repository the workspace has connected.
   */
  function* startedEligibilitySteps(q: Q, current: Scope) {
    const started = current.started;
    if (!started)
      throw new PlacementUnavailableError("Runner session authority is unavailable", {
        missing: "session_missing",
      });
    if (
      current.repository &&
      !(yield* connectedRepositorySteps(
        q,
        started.workspaceId,
        `${current.repository.owner}/${current.repository.repo}`,
      ))
    )
      throw new PlacementUnavailableError("Runner repository is outside workspace access", {
        missing: "access_pending",
        access: "repository",
      });
    const member = yield* workspaceMemberSteps(q, started.workspaceId, started.ownerUserId);
    if (!workspaceMemberUsable(member))
      throw new PlacementUnavailableError("Runner requester is not an active workspace member", {
        missing: "access_pending",
        access: "workspace",
        ...(member ? { denied: true as const } : {}),
      });
    return started;
  }
  function* observeAccountSteps(
    q: Q,
    commandId: string,
    input: {
      classified: ReturnType<typeof classifyAgentFailure>;
      model: string | null;
      observedAt: number;
      startedAt: number;
      prepare: boolean;
    },
  ): Steps<number | null> {
    const owner = yield* commandAccountSteps(q, commandId);
    if (!owner) return null;
    const base = {
      bindingId: owner.bindingId,
      source: "result" as const,
      sourceId: commandId,
      observedAt: input.observedAt,
      now: now(),
    };
    const { kind, quota } = input.classified;
    const observations: AccountObservation[] = [];
    if (kind === "auth") observations.push({ ...base, state: "auth_required" });
    else if (kind === "quota")
      observations.push({ ...base, state: "exhausted", resetsAt: quota!.resetsAt });
    else if (kind === "provider") observations.push({ ...base, state: "restricted" });
    else if (kind === "runner_fault") observations.push({ ...base, state: "runner_fault" });
    else if (kind === "model" && input.model)
      observations.push({ ...base, state: "unsupported_model", model: input.model });
    else if (kind === "ok")
      observations.push({
        ...base,
        observedAt: input.startedAt,
        model: input.model,
        state: "ok",
        clears: [
          "auth",
          "provider",
          "model",
          ...(input.prepare ? [] : (["runner"] as const)),
          ...(input.prepare || quota?.state === "low" ? [] : (["quota"] as const)),
        ],
      });
    if (quota?.state === "low" && kind !== "quota") observations.push({ ...base, state: "low" });
    for (const observation of observations) yield* recordAccountObservationSteps(q, observation);
    if (kind !== "quota") return null;
    return yield* quotaRecheckAtSteps(q, commandId, owner.workspaceId);
  }
  function* admitSteps(
    q: Q,
    input: Parameters<RunnerPlacement["startedSteps"]>[1],
    account: PlacementAccount,
    workspaceId: string,
  ) {
    const agent = input.profile!.agent as RunnerCodingAgent;
    const recorded = yield* commandAccountSteps(q, input.commandId);
    if (
      recorded &&
      (recorded.bindingId !== account.bindingId || recorded.accountId !== account.accountId)
    )
      throw new PlacementRaceError("The command does not carry the sign-in placement chose");
    yield* lockAgentAccountSteps(q, account.accountId);
    const fit = yield* resolveRunnerAccountSteps(
      q,
      { id: input.runnerId },
      workspaceId,
      {
        agent,
        model: input.profile?.model,
        purpose: input.purpose,
        at: now(),
        itemId: input.itemId,
        exceptCommandId: input.commandId,
        bindingId: account.bindingId,
        role: input.role,
      },
      options,
    );
    if ("reason" in fit)
      throw new PlacementRaceError(`default sign-in: ${fit.reason} before assignment`);
    if (fit.account.bindingId !== account.bindingId)
      throw new PlacementRaceError("The agent sign-in changed before assignment");
  }
  function* selectSteps(
    q: Q,
    input: PlacementRequest,
    preview = false,
    precomputed?: PlacementPrecomputed,
  ) {
    input.signal?.throwIfAborted();
    const current = yield* scopeSteps(q, input);
    let admissionRunner: string | null | undefined = null;
    if (
      !preview &&
      !input.skipAdmission &&
      input.purpose === "work" &&
      input.role === "implementer" &&
      input.itemId
    )
      for (const row of yield* schedulerRunnerSlotsSteps(q, now()))
        if (row.itemId === input.itemId) {
          admissionRunner = row.runnerId;
          break;
        }
    const binding = preview ? "" : yield* authoritySteps(q, current);
    const at = now();
    // A task runs on the runners of the person who delegated it, or on a runner that gives
    // each issue its own VM.
    // Preparation probes identities without moving a checkout or resuming an agent session.
    const pinnedRunnerId = input.purpose === "prepare" ? undefined : input.pinnedRunnerId;
    const pinned =
      pinnedRunnerId && pinnedRunnerId !== input.handedOverFrom
        ? yield* runnerIdentitySteps(q, pinnedRunnerId)
        : null;
    const pinnedReachable =
      pinned !== null &&
      pinned.status === "active" &&
      pinned.revokedAt === null &&
      pinned.lastSeenAt !== null &&
      pinned.lastSeenAt > at - RUNNER_ONLINE_MS;
    const groupingSession =
      input.findingGroups && input.purpose === "helper" && current.session
        ? yield* linearSessionInstallationSteps(q, current.session.sessionId)
        : null;
    if (input.findingGroups && !groupingSession?.teamId)
      throw new PlacementUnavailableError("Runner issue team is unavailable", {
        missing: "team_missing",
      });
    const scopes: {
      workspaceId: string;
      teamId: string;
      ownerUserId: string | null;
    }[] = [];
    if (input.findingGroups && input.purpose === "helper") {
      for (const admin of yield* findingGroupingAdminsSteps(q, current.workspace.id))
        if (
          groupingSession?.clientId &&
          (yield* workspaceSessionIdsSteps(
            q,
            current.workspace.id,
            admin.userId,
            groupingSession.clientId,
          )).includes(current.session!.sessionId)
        )
          scopes.push({
            workspaceId: current.workspace.id,
            teamId: groupingSession.teamId!,
            ownerUserId: admin.userId,
          });
    } else scopes.push(yield* eligibilitySteps(q, current));
    const agent = input.profile?.agent as RunnerCodingAgent | undefined;
    const pinnedFit =
      agent !== undefined && pinnedReachable
        ? yield* resolveRunnerAccountSteps(
            q,
            { id: pinnedRunnerId! },
            current.workspace.id,
            {
              agent,
              model: input.profile?.model,
              purpose: input.purpose,
              excludeBindingIds: input.excludeRunnerIds,
              role: input.role,
              at,
              itemId: input.itemId,
            },
            options,
          )
        : null;
    const vmRunners = yield* issueVmRunnersSteps(q);
    const ownVm =
      input.itemId && input.purpose !== "helper"
        ? yield* latestItemIssueVmSteps(q, input.itemId)
        : null;
    const pinRefusals = pinnedFit && "reason" in pinnedFit ? (pinnedFit.refusals ?? []) : null;
    const pinnedOnline =
      pinnedReachable &&
      !(hasLiveIssueVm(ownVm) && ownVm!.runnerId !== pinnedRunnerId) &&
      (agent === undefined ||
        !(yield* modelRefusalSteps(
          q,
          pinnedRunnerId!,
          agent,
          input.profile?.model,
          !!options.apiKeySteps,
          at,
        ))) &&
      !(
        pinRefusals &&
        (pinRefusals.some((refusal) => refusal.code === "runner-fault") ||
          (input.role === "reviewer" &&
            pinRefusals.every((refusal) => UNUSABLE_PIN.has(refusal.reason))))
      );
    const vmReason = (runnerId: string): Omit<PlacementRefusal, "runnerId"> | null =>
      ownVm && hasLiveIssueVm(ownVm)
        ? ownVm.runnerId === runnerId && !["failed", "deleting"].includes(ownVm.state)
          ? null
          : { code: "other", detail: ISSUE_VM_ELSEWHERE }
        : vmRunners.some((vm) => vm.runnerId === runnerId && vm.itemId !== input.itemId)
          ? { code: "other", detail: ISSUE_VM_TAKEN }
          : null;
    const usePrecomputed = precomputed !== undefined && !input.findingGroups && scopes.length === 1;
    const rows: (EligibleRunner & { own: boolean })[] = [];
    for (const owner of scopes)
      for (const runner of usePrecomputed
        ? precomputed.eligible
        : yield* eligibleRunnersSteps(q, {
            ...owner,
            agent,
            purpose: input.findingGroups ? "work" : input.purpose,
            now: at,
            includeRevoked: true,
          })) {
        const refusal: Omit<PlacementRefusal, "runnerId"> | null = !runner.eligible
          ? {
              code: eligibleRefusalCode(runner.reason),
              detail: eligibleReasonText(runner),
              eligibilityReason: runner.reason,
            }
          : pinnedOnline && runner.id !== pinnedRunnerId
            ? { code: "pinned_elsewhere", detail: PINNED_ELSEWHERE }
            : vmReason(runner.id);
        if (refusal) input.onRejected?.({ runnerId: runner.id, ...refusal });
        else
          rows.push({
            ...runner,
            own: runner.eligible ? runner.reason === "own" : runner.ownerId === owner.ownerUserId,
          });
      }
    const lastImplementation = input.itemId
      ? yield* lastSuccessfulImplementationSteps(q, input.itemId)
      : null;
    const ranked: {
      runner: (typeof rows)[number];
      account?: PlacementAccount;
      low: boolean;
      rank: number;
      extra: boolean;
    }[] = [];
    for (const runner of rows) {
      const reject = (detail: string, code: PlacementRefusalCode = "other") =>
        input.onRejected?.({ runnerId: runner.id, code, detail });
      const helper =
        input.purpose === "helper"
          ? yield* runnerHelperAvailabilitySteps(
              q,
              runner.id,
              at,
              !input.findingGroups,
              false,
              input.helperPurpose,
            )
          : null;
      if (helper && !helper.available) {
        reject("helper already running or no free capacity", "no_free_capacity");
        continue;
      }
      if (runner.id === input.handedOverFrom) {
        reject("handed the session over");
        continue;
      }
      const repositoryRefusal =
        current.repository &&
        (usePrecomputed && precomputed.repositoryRefusals.has(runner.id)
          ? (precomputed.repositoryRefusals.get(runner.id) ?? null)
          : yield* repositoryRejectionSteps(
              q,
              runner.id,
              `${current.repository.owner}/${current.repository.repo}`,
            ));
      if (repositoryRefusal) {
        reject(repositoryRefusal);
        continue;
      }
      // Retry exclusions avoid failed hosts for unpinned work. A live run retries a fresh
      // session on its pinned host instead of moving its checkout and held slot.
      if (input.excludeRunnerIds?.includes(runner.id) && !pinnedOnline) {
        reject("excluded after failed attempt");
        continue;
      }
      let fit: { account?: PlacementAccount; low: boolean } = { low: false };
      if (agent !== undefined) {
        const resolved =
          usePrecomputed &&
          !input.excludeRunnerIds?.length &&
          precomputed.accountFits.has(runner.id)
            ? precomputed.accountFits.get(runner.id)!
            : yield* resolveRunnerAccountSteps(
                q,
                runner,
                current.workspace.id,
                {
                  agent,
                  model: input.profile?.model,
                  purpose: input.purpose,
                  excludeBindingIds: input.excludeRunnerIds,
                  role: input.role,
                  at,
                  itemId: input.itemId,
                },
                options,
              );
        if ("reason" in resolved) {
          for (const refusal of resolved.refusals?.length ? resolved.refusals : [resolved])
            input.onRejected?.({
              runnerId: runner.id,
              code: accountRefusalCode(refusal),
              detail: refusal.reason,
              ...(refusal.models ? { models: refusal.models } : {}),
              ...(refusal.code === "busy"
                ? {
                    accountLimit: {
                      runnerId: runner.id,
                      agent,
                      model: input.profile?.model ?? null,
                      role: input.role,
                      purpose: input.purpose,
                      catalog: true,
                    },
                  }
                : {}),
              ...(refusal.until === undefined || refusal.code === "runner-fault"
                ? {}
                : { until: refusal.until }),
            });
          continue;
        }
        fit = resolved;
      }
      // Preparation must probe fresh identities; preflight compares them against each other.
      // A fresh session may correct a reported model mismatch. The work receipt still rejects
      // actual implementer-model reuse, and failover bounds the number of attempts.
      if (
        !(pinnedOnline && input.excludeRunnerIds?.includes(runner.id)) &&
        input.purpose !== "prepare" &&
        input.role === "reviewer" &&
        lastImplementation?.model &&
        (input.profile?.model ?? runner.resolvedModel) === lastImplementation.model
      ) {
        reject("reviewer model matches implementation model");
        continue;
      }
      const reviewRank =
        input.role === "reviewer" && lastImplementation?.runnerId === runner.id ? 1 : 0;
      const rank = (helper?.preempts ? 1000 : 0) + reviewRank * 10 + (runner.own ? 0 : 1);
      ranked.push({ runner, ...fit, rank, extra: runner.quotaState === "spent_extra" });
    }
    // A run leaving its pinned runner goes first to a free runner that can restore its saved
    // agent session, the agent version that wrote it ahead of other versions. It never waits
    // for a busy one: the others follow, and the restore falls back there with its reason.
    const restore =
      pinnedRunnerId && !pinnedOnline && input.role === "implementer" && input.purpose === "work"
        ? input.restore
        : undefined;
    const restorers = new Set<string>();
    if (restore) {
      const runId = current.item?.currentRunId ?? "";
      for (const entry of ranked) {
        const id = entry.runner.id;
        const target = yield* restore(q, id, entry.account);
        const free =
          target &&
          (yield* runnerHasCapacitySteps(
            q,
            id,
            at,
            runId,
            (input.reserved?.get(id) ?? 0) +
              (yield* runnerSlotsHeldBetweenCommandsSteps(q, id, at, runId)),
          ));
        entry.rank += !free ? 200 : target.sameVersion ? 0 : 100;
        if (free) restorers.add(`${id}:${entry.account?.bindingId ?? ""}`);
      }
    }
    const session =
      !pinnedRunnerId && input.role === "implementer" && input.purpose === "work" && input.session;
    const holder = session
      ? ranked.find(
          ({ runner, account }) =>
            runner.id === session.runnerId &&
            (session.bindingId === undefined || account?.bindingId === session.bindingId),
        )
      : undefined;
    let heldForSession = false;
    if (holder && input.itemId) {
      const runId = current.item?.currentRunId ?? "";
      const held =
        (yield* runnerSlotsHeldBetweenCommandsSteps(q, holder.runner.id, at, runId)) +
        (input.reserved?.get(holder.runner.id) ?? 0) +
        (yield* pinnedSlotsReservedSteps(q, holder.runner.id, input.itemId, at));
      if (yield* runnerHasCapacitySteps(q, holder.runner.id, at, runId, held)) {
        holder.rank = -1;
        sessionWaits.delete(input.itemId);
      } else {
        const waiting = sessionWaits.get(input.itemId);
        const since =
          waiting?.runnerId === holder.runner.id && at - waiting.seen < 2 * SESSION_GRACE_MS
            ? waiting.since
            : at;
        sessionWaits.set(input.itemId, { runnerId: holder.runner.id, since, seen: at });
        heldForSession = at - since < SESSION_GRACE_MS;
      }
    } else if (session && input.itemId) sessionWaits.delete(input.itemId);
    if (heldForSession) ranked.splice(0, ranked.length, holder!);
    const load = yield* runnerLoadSteps(
      q,
      ranked.map(({ runner }) => runner.id),
      at,
      input.reserved,
    );
    const saturated = new Set<string>();
    for (const { runner } of ranked)
      if (
        ((yield* runnerCpuPercentSteps(q, runner.id, at - CPU_REPORT_MAX_AGE_MS)) ?? 0) >=
        CPU_SATURATED_PERCENT
      )
        saturated.add(runner.id);
    const spare = ranked.some(
      ({ runner }) => load.get(runner.id)!.current < 1 && !saturated.has(runner.id),
    );
    const full = (id: string) => Number(load.get(id)!.current >= 1 || (spare && saturated.has(id)));
    ranked.sort((a, b) => {
      const left = load.get(a.runner.id)!;
      const right = load.get(b.runner.id)!;
      return (
        Number(a.extra) - Number(b.extra) ||
        a.rank - b.rank ||
        full(a.runner.id) - full(b.runner.id) ||
        Number(a.low) - Number(b.low) ||
        b.runner.priority - a.runner.priority ||
        right.current - left.current ||
        right.slots - left.slots ||
        right.recent - left.recent ||
        b.runner.lastUsedAt - a.runner.lastUsedAt ||
        a.runner.id.localeCompare(b.runner.id)
      );
    });
    if (admissionRunner) {
      const runId = current.item?.currentRunId ?? "";
      function* freeSteps(id: string) {
        return yield* runnerHasCapacitySteps(
          q,
          id,
          at,
          runId,
          (yield* runnerSlotsHeldBetweenCommandsSteps(q, id, at, runId)) +
            (input.reserved?.get(id) ?? 0) +
            (yield* pinnedSlotsReservedSteps(q, id, input.itemId!, at)),
        );
      }
      let chosen: (typeof ranked)[number] | undefined;
      for (const entry of ranked)
        if (entry.runner.id === admissionRunner && (yield* freeSteps(entry.runner.id))) {
          chosen = entry;
          break;
        }
      let replacement = chosen;
      if (!replacement)
        for (const entry of ranked)
          if (yield* freeSteps(entry.runner.id)) {
            replacement = entry;
            break;
          }
      if (!chosen)
        yield* setSchedulerRunnerSlotSteps(q, input.itemId!, replacement?.runner.id ?? null);
      if (replacement) ranked.splice(0, ranked.length, replacement);
    }
    if (!preview) {
      for (const [key, admission] of admissions)
        if (admission.expiresAt <= at) admissions.delete(key);
      for (const { runner, account, extra } of ranked)
        admissions.set(admissionKey(runner.id, input, account?.bindingId ?? null), {
          request: input,
          ...(account ? { account } : {}),
          scope: binding,
          policy: yield* policySteps(q, runner.id, input.profile?.agent),
          reason: restorers.has(`${runner.id}:${account?.bindingId ?? ""}`)
            ? "session_restore"
            : extra
              ? "extra_usage"
              : null,
          expiresAt: at + 15_000,
        });
    }
    return ranked.map(({ runner, account }) => ({
      id: runner.id,
      workspaceId: runner.workspaceId,
      ...(account ? { account } : {}),
    }));
  }
  function* startedSteps(q: Q, input: Parameters<RunnerPlacement["startedSteps"]>[1]) {
    const key = admissionKey(input.runnerId, input, input.account?.bindingId ?? null);
    const admission = admissions.get(key);
    const changed = (reason: string) =>
      new PlacementRaceError(`Runner selection authority changed before assignment (${reason})`);
    if (!admission) throw changed("admission missing");
    if (input.account?.accountId !== admission.account?.accountId) throw changed("account");
    if (admission.expiresAt <= now()) throw changed("expired");
    if (!Bun.deepEquals(admission.request.profile, input.profile)) throw changed("request");
    try {
      if (admission.scope !== (yield* authoritySteps(q, yield* scopeSteps(q, admission.request))))
        throw changed("scope");
    } catch (error) {
      if (error instanceof PlacementUnavailableError) throw changed("scope");
      throw error;
    }
    if (admission.policy !== (yield* policySteps(q, input.runnerId, input.profile?.agent)))
      throw changed("policy");
    const runner = yield* runnerIdentitySteps(q, input.runnerId);
    if (!runner || runner.status !== "active" || runner.revokedAt !== null)
      throw new PlacementRaceError("Runner identity changed before assignment");
    if (input.profile && admission.account)
      yield* admitSteps(q, input, admission.account, runner.workspaceId);
    if (input.profile)
      yield* chargeRunnerAgentSteps(q, {
        runnerId: input.runnerId,
        agent: input.profile.agent,
        at: input.startedAt,
      });
    yield* insertRunnerExecutionUsageSteps(q, {
      commandId: input.commandId,
      runnerId: input.runnerId,
      ownerUserId: runner.ownerId,
      itemId: input.itemId ?? null,
      runId: input.runId ?? null,
      agent: input.profile?.agent ?? null,
      model: input.profile?.model ?? null,
      role: input.role,
      purpose: input.purpose,
      startedAt: input.startedAt,
      placementReason: admission.reason,
    });
    admissions.delete(key);
    if (input.itemId && input.role === "implementer" && input.purpose === "work")
      sessionWaits.delete(input.itemId);
  }
  function* finishedSteps(
    q: Q,
    input: Parameters<RunnerPlacement["finishedSteps"]>[1],
  ): Steps<PlacementDisposition> {
    const usage = yield* runnerExecutionReceiptSteps(q, input.commandId, input.runnerId);
    if (!usage) throw new Error("Runner usage receipt is not bound to an assignment");
    const result = input.result;
    if ((!result && !input.failure) || (result && result.commandId !== input.commandId))
      throw new Error("Runner result is not bound to its command");
    const selected = input.profile?.model;
    const missing = selected
      ? [selected, selected.replace(/\[1m\]$/i, "")].find((id) =>
          new RegExp(
            `Agent does not advertise model ${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.?(?:\\s|$)`,
          ).test(result?.errorMessage ?? ""),
        )
      : undefined;
    // A replay after a restart repeats the recorded decision without counting usage again.
    if (usage.endedAt !== null)
      return {
        ...(missing ? { modelMissing: missing } : {}),
        retryable: RETRYABLE_OUTCOMES.has(usage.outcome ?? ""),
        ...(usage.outcome === "quota_exhausted"
          ? { usageLimit: { resetsAt: usage.resetsAt } }
          : {}),
      };
    const classified = classifyAgentFailure({
      ...(result ? { result } : {}),
      ...(input.failure ? { failure: input.failure } : {}),
      now: input.finishedAt,
    });
    const quota = classified.quota;
    const retryable =
      input.failure === "heartbeat_lost" ||
      result?.authRequired === true ||
      quota?.state === "exhausted";
    const success =
      !input.failure &&
      !retryable &&
      (!result ||
        (result.stopReason === "end_turn" &&
          !result.cancelled &&
          !result.timedOut &&
          !result.errorMessage));
    const model = result?.identity?.model ?? null;
    const latestImplementation = usage.itemId
      ? yield* lastSuccessfulImplementationSteps(q, usage.itemId)
      : null;
    const modelConflict =
      success &&
      usage.purpose === "work" &&
      usage.role === "reviewer" &&
      model !== null &&
      model === latestImplementation?.model;
    yield* finishRunnerExecutionUsageSteps(q, {
      commandId: input.commandId,
      endedAt: input.finishedAt,
      outcome: modelConflict
        ? "model_conflict"
        : success
          ? "success"
          : result?.authRequired
            ? "auth_required"
            : quota?.state === "exhausted"
              ? "quota_exhausted"
              : (input.failure ?? "error"),
      resolvedModel: model,
      outputBytes:
        result && "text" in result
          ? Buffer.byteLength(result.text)
          : result?.reviewText
            ? Buffer.byteLength(result.reviewText)
            : 0,
      resetsAt: quota?.state === "exhausted" ? quota.resetsAt : null,
    });
    const accountUsage = yield* commandAccountSteps(q, input.commandId);
    if (
      accountUsage?.named &&
      ["claude", "codex"].includes(accountUsage.agent) &&
      (yield* agentCredentialCiphertextSteps(q, accountUsage.accountId))?.ciphertext
    )
      yield* enqueueJobSteps(q, {
        queue: "agent.usage.after-run",
        payload: { accountId: accountUsage.accountId },
        now: input.finishedAt,
      });
    const runsAsDefault = (yield* commandAccountSteps(q, input.commandId))?.named !== true;
    const staleCredential =
      classified.kind === "quota" &&
      (yield* credentialSavedAfterSteps(q, accountUsage?.accountId, usage.startedAt));
    if (usage.agent && runsAsDefault && !staleCredential)
      yield* settleRunnerAgentSteps(q, {
        runnerId: input.runnerId,
        agent: usage.agent,
        quota,
        clearQuota: success && usage.purpose !== "prepare",
        model,
      });
    const recheckAt = staleCredential
      ? null
      : yield* observeAccountSteps(q, input.commandId, {
          classified,
          model: input.profile?.model ?? model,
          observedAt: input.finishedAt,
          startedAt: usage.startedAt,
          prepare: usage.purpose === "prepare",
        });
    if (
      usage.agent &&
      runsAsDefault &&
      quota?.state === "exhausted" &&
      quota.resetsAt === null &&
      recheckAt
    )
      yield* setRunnerAgentCooldownSteps(q, input.runnerId, usage.agent, recheckAt);
    if (missing && usage.agent)
      yield* dropCatalogModelSteps(q, {
        runnerId: input.runnerId,
        agent: usage.agent,
        model: missing,
        startedAt: usage.startedAt,
      });
    return {
      ...(missing ? { modelMissing: missing } : {}),
      retryable: retryable || modelConflict,
      ...(quota?.state === "exhausted"
        ? {
            usageLimit: {
              resetsAt: quota.resetsAt,
              ...(quota.resetsAt === null && recheckAt ? { recheckAt } : {}),
            },
          }
        : {}),
    };
  }
  return {
    previewWithPrecomputedSteps: (
      q: Q,
      input: PlacementRequest,
      precomputed?: PlacementPrecomputed,
    ) => selectSteps(q, input, true, precomputed),
    previewSteps: (q: Q, input: PlacementRequest) => selectSteps(q, input, true),
    candidates: (input: PlacementRequest) => store.run((q) => selectSteps(q, input)),
    setupNeed: (input: PlacementRequest) =>
      store.run(function* (q) {
        if (!input.profile) return null;
        const owner = yield* eligibilitySteps(q, yield* scopeSteps(q, input));
        const runners = yield* eligibleRunnersSteps(q, {
          ...owner,
          agent: input.profile.agent,
          purpose: "work",
          now: now(),
        });
        return yield* runnerSetupNeedSteps(q, runners, owner, input.profile.agent);
      }),
    repositoryRefusals: (input: PlacementRequest) =>
      store.run((q) =>
        input.itemId
          ? itemRepositoryRefusalsSteps(q, { itemId: input.itemId, now: now() })
          : syncSteps(() => null),
      ),
    startedSteps,
    finishedSteps,
  };
}

export function createRunnerPlacement(options: PlacementOptions): RunnerPlacement {
  const { previewWithPrecomputedSteps: _, ...placement } = createRunnerPlacementInternal(options);
  return placement;
}

export function previewRunnerPlacementSteps(
  q: Q,
  options: PlacementOptions,
  input: PlacementRequest,
  precomputed?: PlacementPrecomputed,
) {
  return createRunnerPlacementInternal(options).previewWithPrecomputedSteps(q, input, precomputed);
}
