import { SUPPORTED_AGENTS } from "../core";
import { bindingReadinessSteps } from "./account-health";
import { isWorkspaceAdmin } from "../workspace";
import {
  listAgentBindingsSteps,
  connectedRepositoryTeamIdsSteps,
  delegatedLinearUserIdSteps,
  eligibleRunnerRowsSteps,
  getWorkItemRepositoryChoiceSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  listRepositoryCandidatesSteps,
  itemOwnerScopeRowSteps,
  lastItemRunnerSteps,
  ownerAgentSignInSteps,
  ownerHasSignedInAgentAccountSteps,
  runnerFilesystemsSteps,
  runnerHostVersionSteps,
  runnerIsVmHostSteps,
  runnerNameSteps,
  runnerRepositoryRefusalSteps,
  runnerUpgradingToSteps,
  RUNNER_ONLINE_MS,
  standaloneTeamId,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceUserIdForLinearUserSteps,
  type PlacementRefusalCode,
  type Q,
  type RunnerVerdictsMissing,
  type Steps,
} from "../db";
import {
  filesystemAlmostFull,
  MINIMUM_RUNNER_VERSION,
  runnerReleaseAtLeast,
} from "../runner-protocol";
import type {
  EligibleRunner,
  EligibleRunnerReason,
  EligibleRunnersInput,
  RepositoryRefusal,
} from "./index";
import type { RunnerSetupNeed } from "../core";

export { RUNNER_ONLINE_MS };

export function* eligibleRunnersSteps(q: Q, input: EligibleRunnersInput): Steps<EligibleRunner[]> {
  const at = input.now ?? Date.now();
  const rows = yield* eligibleRunnerRowsSteps(
    q,
    input.workspaceId,
    input.agent ?? "",
    input.includeRevoked === true,
  );
  const runners: EligibleRunner[] = [];
  for (const { status, revokedAt, lastSeenAt, ...runner } of rows) {
    let upgradingTo: string | null = null;
    let diskFull: string | undefined;
    const checkedPause =
      status === "paused" &&
      input.checkPaused &&
      runner.isolation === "none" &&
      runner.ownerId === input.ownerUserId;
    const checkedReason = yield* reasonSteps();
    const readyWhenResumed = checkedPause && checkedReason === "own";
    const reason = readyWhenResumed ? "paused" : checkedReason;
    runners.push({
      ...runner,
      eligible: reason === "own" || reason === "issue-vm",
      reason,
      ...(upgradingTo === null ? {} : { upgradingTo }),
      ...(diskFull && { diskFull }),
      ...(readyWhenResumed ? { readyWhenResumed: true } : {}),
    });
    function* reasonSteps(): Steps<EligibleRunnerReason> {
      if (input.agent && !SUPPORTED_AGENTS.some((agent) => agent === input.agent))
        return "agent-not-signed-in";
      if (revokedAt !== null || status === "revoked") return "revoked";
      if (yield* runnerIsVmHostSteps(q, runner.id)) return "vm-host";
      const own = input.ownerUserId !== null && runner.ownerId === input.ownerUserId;
      if (!own && runner.isolation !== "issue_vm") return "not-yours";
      const member = yield* workspaceMemberSteps(q, input.workspaceId, runner.ownerId);
      if (!workspaceMemberUsable(member)) return "owner-inactive";
      if (!isWorkspaceAdmin(member.role) && !member.teamIds.includes(input.teamId))
        return "owner-not-in-team";
      if ((lastSeenAt ?? 0) <= at - RUNNER_ONLINE_MS) return "offline";
      if (status !== "active" && !checkedPause) return "paused";
      upgradingTo = yield* runnerUpgradingToSteps(q, runner.id);
      if (upgradingTo !== null) return "upgrading";
      if (input.purpose !== "prepare") {
        if (
          !runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runner.id), MINIMUM_RUNNER_VERSION)
        )
          return "outdated";
        for (const filesystem of yield* runnerFilesystemsSteps(q, runner.id))
          diskFull ??= filesystemAlmostFull(filesystem) ?? undefined;
        if (diskFull) return "disk-full";
        if (input.agent !== undefined && !checkedPause) {
          let expired = false;
          let healthy = false;
          let signInsOnDisk = false;
          for (const binding of yield* listAgentBindingsSteps(q, input.workspaceId)) {
            if (binding.runnerId !== runner.id || binding.agent !== input.agent) continue;
            const readiness = yield* bindingReadinessSteps(q, { bindingId: binding.id, now: at });
            if (
              readiness.ready ||
              (readiness.reason === "auth-required" && readiness.until !== null) ||
              [
                "busy",
                "exhausted",
                "provider-restricted",
                "unsupported-model",
                "runner-fault",
              ].includes(readiness.reason)
            )
              healthy = true;
            else if (readiness.reason === "auth-required") expired = true;
            else if (readiness.reason === "sign-ins-on-disk") signInsOnDisk = true;
          }
          if (!healthy && signInsOnDisk) return "sign-ins-on-disk";
          if (!healthy) return expired ? "auth-expired" : "agent-not-signed-in";
        }
      }
      return own ? "own" : "issue-vm";
    }
  }
  return runners;
}

/** A rejection reason as placement reports it: an outdated runner names the release it needs. */
export function eligibleReasonText({
  reason,
  upgradingTo,
  diskFull,
}: Pick<EligibleRunner, "reason" | "upgradingTo" | "diskFull">): string {
  if (reason === "upgrading") return `upgrading to ${upgradingTo}`;
  if (reason === "disk-full" && diskFull) return diskFull;
  if (reason === "outdated") return `Upgrade this runner to ${MINIMUM_RUNNER_VERSION.join(".")}`;
  if (reason === "auth-expired") return "sign-in expired";
  if (reason === "sign-ins-on-disk")
    return "the issue VM keeps sign-ins on disk; its account homes are not on a tmpfs";
  return reason === "vm-host" ? "hosts issue VMs only" : reason;
}

const ELIGIBLE_REFUSAL_CODES: Partial<Record<EligibleRunnerReason, PlacementRefusalCode>> = {
  "not-yours": "not_yours",
  "agent-not-signed-in": "not_signed_in",
  "auth-expired": "auth_expired",
  offline: "offline",
  paused: "paused",
  upgrading: "upgrading",
};

export function eligibleRefusalCode(reason: EligibleRunnerReason): PlacementRefusalCode {
  return ELIGIBLE_REFUSAL_CODES[reason] ?? "other";
}

function* runnerNameOrIdSteps(q: Q, runnerId: string) {
  return (yield* runnerNameSteps(q, runnerId)) ?? runnerId;
}

/**
 * Why `ownerUserId` has no runner Paws may use for `agent`, from `eligibleRunners` with purpose
 * `work`. Null when a runner is eligible, busy or not, or one the owner may use is only offline,
 * paused or outdated, so placement waits and names it.
 */
export function* runnerSetupNeedSteps(
  q: Q,
  runners: readonly EligibleRunner[],
  owner: { workspaceId: string; ownerUserId: string | null },
  agent: string,
): Steps<RunnerSetupNeed | null> {
  if (owner.ownerUserId && !(yield* ownerHasSignedInAgentAccountSteps(q, owner, agent)))
    return { reason: "no-agent-account", agent };
  if (runners.some((runner) => runner.eligible)) return null;
  const usable = (runner: EligibleRunner) =>
    runner.ownerId === owner.ownerUserId || runner.isolation === "issue_vm";
  if (runners.some((runner) => usable(runner) && runner.reason === "auth-expired")) {
    const { expiredLabel } = yield* ownerAgentSignInSteps(q, owner, agent);
    if (expiredLabel) return { reason: "sign-in-expired", agent, accountLabel: expiredLabel };
  }
  const signIn = runners.find(
    (runner) =>
      runner.ownerId === owner.ownerUserId &&
      (runner.reason === "agent-not-signed-in" || runner.reason === "auth-expired"),
  );
  if (signIn)
    return {
      reason: "agent-not-signed-in",
      runnerId: signIn.id,
      runnerName: yield* runnerNameOrIdSteps(q, signIn.id),
      agent,
    };
  if (
    runners.some(
      (runner) =>
        usable(runner) &&
        ["offline", "paused", "outdated", "upgrading", "disk-full"].includes(runner.reason),
    )
  )
    return null;
  return { reason: "no-runner" };
}

/** The workspace, team and owner of a work item, or null when one is unknown. */
export function* itemOwnerScopeSteps(q: Q, itemId: string) {
  const found = yield* itemOwnerScopeOutcomeSteps(q, itemId);
  return "missing" in found ? null : found;
}

type ItemOwnerScope = { workspaceId: string; teamId: string; ownerUserId: string };

/**
 * The scope of an item started in Paws, which has no Linear session: the workspace of its start
 * record and the person who started it. Its team is the workspace's own team when the starter is
 * in it, else the first of the starter's teams that maps the item's repository, else the
 * starter's first team. Runner checks then hold the same as for work from Linear.
 */
export function* startedItemScopeSteps(
  q: Q,
  input: { itemId: string; workspaceId: string | null; ownerUserId: string | null },
): Steps<ItemOwnerScope | RunnerVerdictsMissing> {
  const { itemId, workspaceId, ownerUserId } = input;
  if (!workspaceId) return { missing: "workspace_missing" };
  if (!ownerUserId) return { missing: "owner_missing" };
  const member = yield* workspaceMemberSteps(q, workspaceId, ownerUserId);
  const binding = yield* getWorkItemRepositorySteps(q, itemId);
  const mapped = binding
    ? yield* connectedRepositoryTeamIdsSteps(q, workspaceId, `${binding.owner}/${binding.repo}`)
    : [];
  const own = standaloneTeamId(workspaceId);
  const teamId =
    [own, ...mapped].find((id) => member?.teamIds.includes(id)) ?? member?.teamIds[0] ?? own;
  return { workspaceId, teamId, ownerUserId };
}

export function* itemOwnerScopeOutcomeSteps(
  q: Q,
  itemId: string,
): Steps<ItemOwnerScope | RunnerVerdictsMissing> {
  const scope = yield* itemOwnerScopeRowSteps(q, itemId);
  if (!scope) return { missing: "discard" };
  if (!scope.sessionId && scope.startedBy)
    return yield* startedItemScopeSteps(q, {
      itemId,
      workspaceId: scope.workspaceId,
      ownerUserId: scope.ownerUserId ?? scope.startedBy,
    });
  if (!scope.sessionId) return { missing: "session_missing" };
  if (!scope.workspaceId) return { missing: "workspace_missing" };
  if (!scope.teamId) return { missing: "team_missing" };
  const delegator = yield* delegatedLinearUserIdSteps(q, itemId);
  const ownerUserId =
    scope.ownerUserId ??
    (delegator ? yield* workspaceUserIdForLinearUserSteps(q, delegator) : null);
  if (!ownerUserId) return { missing: "owner_missing" };
  return { workspaceId: scope.workspaceId, teamId: scope.teamId, ownerUserId };
}

type ItemRunnerInput = { itemId: string; agent: string; now?: number };

function* itemWorkRunnersSteps(q: Q, input: ItemRunnerInput) {
  const scope = yield* itemOwnerScopeSteps(q, input.itemId);
  if (!scope) return null;
  const runners = yield* eligibleRunnersSteps(q, {
    ...scope,
    agent: input.agent,
    purpose: "work",
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  return { scope, runners };
}

/**
 * Whether the person who owns a work item has a runner they may use for its work right now, by
 * the same check placement uses. Null when the item has neither a Linear session nor a start, or
 * no workspace, team or owner yet, so the caller keeps its usual behavior.
 */
export function* itemOwnerHasEligibleRunnerSteps(q: Q, input: ItemRunnerInput) {
  const found = yield* itemWorkRunnersSteps(q, input);
  if (!found) return null;
  if (!(yield* ownerHasSignedInAgentAccountSteps(q, found.scope, input.agent)))
    return "no-agent-account" as const;
  return found.runners.some((runner) => runner.eligible);
}

/**
 * Why the owner of a work item has no runner Paws may use, as `runnerSetupNeed` decides it. Null
 * when a runner is usable or only offline, or when the item's scope is not known yet.
 */
export function* itemOwnerRunnerSetupNeedSteps(q: Q, input: ItemRunnerInput) {
  const found = yield* itemWorkRunnersSteps(q, input);
  return found === null
    ? null
    : yield* runnerSetupNeedSteps(q, found.runners, found.scope, input.agent);
}

/**
 * A runner the owner of a work item may use for its work right now, for the line that says where
 * a held item starts. The owner's own runner comes first, then by name. Placement still makes
 * its own choice among every eligible runner. Null when none is eligible or the scope is unknown.
 */
export function* itemOwnerEligibleRunnerSteps(q: Q, input: ItemRunnerInput) {
  const found = yield* itemWorkRunnersSteps(q, input);
  if (!found) return null;
  const named: { id: string; own: boolean; name: string }[] = [];
  for (const runner of found.runners)
    if (runner.eligible)
      named.push({
        id: runner.id,
        own: runner.ownerId === found.scope.ownerUserId,
        name: yield* runnerNameOrIdSteps(q, runner.id),
      });
  named.sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name));
  return named[0] ? { id: named[0].id, name: named[0].name } : null;
}

export function* itemRepositoryRunnerSteps(q: Q, input: { itemId: string; now?: number }) {
  const scope = yield* itemOwnerScopeSteps(q, input.itemId);
  if (!scope) return null;
  const last = yield* lastItemRunnerSteps(q, input.itemId);
  const eligible: EligibleRunner[] = [];
  for (const runner of yield* eligibleRunnersSteps(q, {
    ...scope,
    agent: last?.agent ?? "",
    purpose: "prepare",
    ...(input.now === undefined ? {} : { now: input.now }),
  }))
    if (
      runner.eligible &&
      runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runner.id), MINIMUM_RUNNER_VERSION)
    )
      eligible.push(runner);
  const runner =
    eligible.find((candidate) => candidate.id === last?.runnerId) ??
    eligible.find((candidate) => candidate.ownerId === scope.ownerUserId) ??
    eligible[0];
  return runner ? { id: runner.id, workspaceId: runner.workspaceId } : null;
}

const OUT_OF_SCOPE = new Set<EligibleRunnerReason>([
  "not-yours",
  "revoked",
  "owner-inactive",
  "owner-not-in-team",
]);

export function isInRunnerScope(reason?: EligibleRunnerReason): boolean {
  return reason === undefined || !OUT_OF_SCOPE.has(reason);
}

function* itemRepositoryRunnersSteps(q: Q, input: { itemId: string; now?: number }) {
  const scope = yield* itemOwnerScopeSteps(q, input.itemId);
  const binding = yield* getWorkItemRepositorySteps(q, input.itemId);
  if (!scope || !binding) return null;
  const runners = (yield* eligibleRunnersSteps(q, {
    ...scope,
    agent: "",
    purpose: "prepare",
    ...(input.now === undefined ? {} : { now: input.now }),
  })).filter((runner) => !OUT_OF_SCOPE.has(runner.reason));
  return { repository: `${binding.owner}/${binding.repo}`, runners };
}

export function* itemRepositoryAllowedOnSteps(
  q: Q,
  input: { itemId: string; runnerId: string; now?: number },
) {
  const found = yield* itemRepositoryRunnersSteps(q, input);
  return (
    found !== null &&
    found.runners.some((runner) => runner.id === input.runnerId) &&
    (yield* runnerRepositoryRefusalSteps(q, input.runnerId, found.repository)) === null
  );
}

function* itemReleaseRepositoriesSteps(q: Q, itemId: string): Steps<string[]> {
  const binding =
    (yield* getWorkItemRepositorySteps(q, itemId)) ??
    (yield* getWorkItemRepositoryChoiceSteps(q, itemId));
  if (binding) return [`${binding.owner}/${binding.repo}`];
  const sessionKey = (yield* getWorkItemSteps(q, itemId))?.sessionKey ?? null;
  return (yield* listRepositoryCandidatesSteps(q, sessionKey, [])).map(
    (candidate) => `${candidate.owner}/${candidate.repo}`,
  );
}

export function* itemRunnerOnReleaseSteps(q: Q, itemId: string, tag: string): Steps<boolean> {
  const match = tag.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  const scope = match && (yield* itemOwnerScopeSteps(q, itemId));
  if (!match || !scope) return false;
  const release = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  const repositories = yield* itemReleaseRepositoriesSteps(q, itemId);
  const runners = yield* eligibleRunnersSteps(q, { ...scope, agent: "", purpose: "prepare" });
  for (const runner of runners) {
    if (!runner.eligible) continue;
    if (!runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runner.id), release)) continue;
    if (repositories.length === 0) return true;
    for (const repository of repositories)
      if ((yield* runnerRepositoryRefusalSteps(q, runner.id, repository)) === null) return true;
  }
  return false;
}

export function* itemRepositoryRefusalsSteps(q: Q, input: { itemId: string; now?: number }) {
  const found = yield* itemRepositoryRunnersSteps(q, input);
  if (!found || found.runners.length === 0) return null;
  const { repository, runners } = found;
  const refusals: RepositoryRefusal[] = [];
  for (const runner of runners) {
    const refusal = yield* runnerRepositoryRefusalSteps(q, runner.id, repository);
    if (refusal === null) return null;
    refusals.push({
      runnerId: runner.id,
      runnerName: yield* runnerNameOrIdSteps(q, runner.id),
      code: refusal.list === "admin" ? "repository_admin" : "repository_host",
      allowed: refusal.allowed,
    });
  }
  return { repository, refusals };
}
