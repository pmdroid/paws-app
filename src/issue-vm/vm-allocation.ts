import {
  attachVmAllocationSteps,
  endVmAllocationSteps,
  vmAllocationForUpdateSteps,
  vmAllocationIntervalsSteps,
  lockVmAllocationBudgetSteps,
  lockIssueVmSteps,
  openVmAllocationSteps,
  openVmAllocationsSteps,
  type Db,
  type Q,
  type Steps,
  type VmAllocationIdentity,
} from "../db";
import { knownVm } from "../plugins";
import { issueVmMemberSpendSteps, issueVmSpendSteps } from "./spend";

const MICRO = 1_000_000;
const PROVIDER_ID = /^[1-9][0-9]{0,18}$/;

type Claim = { vmId: string; generation: number; now: number; provider: string };
type Request = Claim & {
  installationId: string;
  serverType: string;
  location: string;
  rate: number;
  /* Invariant: False once an admin saved other provider settings than this process runs with. */
  settingsCurrent?: (q: Q) => Steps<boolean>;
};

type ReservationResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "invalid_quote"
        | "stale_claim"
        | "settings_changed"
        | "capacity"
        | "monthly_limit"
        | "member_monthly_limit"
        | "already_reserved";
    };

/* Invariant: Reserve the fixed price before the provider request. Duplicate calls
 * never authorize another create. An uncertain create holds the slot until reconciliation proves
 * exact cleanup. This avoids accidentally paying for multiple resources under a one-VM canary.
 */
export async function reserveIssueVmAllocation(
  store: Db,
  input: Request & { provider: string },
): Promise<ReservationResult> {
  const { rate } = input;
  if (!Number.isSafeInteger(rate) || rate <= 0 || !Number.isSafeInteger(input.now))
    return { ok: false, reason: "invalid_quote" };
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (
      vm === null ||
      vm.provider !== input.provider ||
      vm.generation !== input.generation ||
      vm.state !== "creating" ||
      vm.operation !== "create" ||
      vm.want !== "awake" ||
      vm.releasedAt != null ||
      vm.deadlineAt === null ||
      vm.deadlineAt <= input.now
    )
      return { ok: false, reason: "stale_claim" };
    yield* lockVmAllocationBudgetSteps(q, vm.workspaceId);
    if ((yield* vmAllocationForUpdateSteps(q, input.vmId)) !== null)
      return { ok: false, reason: "already_reserved" };
    if (input.settingsCurrent && !(yield* input.settingsCurrent(q)))
      return { ok: false, reason: "settings_changed" };
    // Invariant: A later reservation may have obtained the budget lock first.
    const later = yield* vmAllocationIntervalsSteps(q, {
      workspaceId: vm.workspaceId,
      from: input.now,
      to: Number.MAX_SAFE_INTEGER,
    });
    for (const row of later)
      if ((row.endedAt ?? row.startedAt) > input.now && row.cleanup !== "not_allocated")
        return { ok: false, reason: "monthly_limit" };
    const { workspaceId, memberUserId } = vm;
    const fits = (spend: { spentUsd: number | null; monthlyLimitUsd: number }) =>
      spend.spentUsd !== null &&
      rate <= Math.floor(spend.monthlyLimitUsd * MICRO) - Math.round(spend.spentUsd * MICRO);
    if (!fits(yield* issueVmSpendSteps(q, { workspaceId, at: input.now })))
      return { ok: false, reason: "monthly_limit" };
    if (
      vm.executionId === null &&
      !fits(yield* issueVmMemberSpendSteps(q, { workspaceId, memberUserId, at: input.now }))
    )
      return { ok: false, reason: "member_monthly_limit" };
    if (
      !(yield* openVmAllocationSteps(q, {
        vmId: vm.id,
        generation: vm.generation,
        installationId: input.installationId,
        serverType: input.serverType,
        location: input.location,
        hourlyUsdMicros: rate,
        startedAt: input.now,
      }))
    )
      return { ok: false, reason: "capacity" };
    return { ok: true };
  });
}

function validIdentity(identity: VmAllocationIdentity, provider: string) {
  // Security: The ledger was made for these servers, so a wrong ID can never pass for one of them.
  if (!knownVm(provider)?.allocationLedger) {
    const { serverId, primaryIpv4Id, primaryIpv6Id } = identity;
    const values = [serverId, primaryIpv4Id, primaryIpv6Id];
    return (
      !!serverId &&
      (!primaryIpv6Id || !!primaryIpv4Id) &&
      values.every((id) => typeof id === "string" && /^[a-zA-Z0-9_.:-]{0,255}$/.test(id)) &&
      new Set(values.filter(Boolean)).size === values.filter(Boolean).length
    );
  }
  return (
    [identity.serverId, identity.primaryIpv4Id, identity.primaryIpv6Id].every((id) =>
      PROVIDER_ID.test(id),
    ) && identity.primaryIpv4Id !== identity.primaryIpv6Id
  );
}

function identityMatches(
  stored: { serverId: string | null; primaryIpv4Id: string | null; primaryIpv6Id: string | null },
  seen: VmAllocationIdentity,
) {
  return (
    stored.serverId === seen.serverId &&
    stored.primaryIpv4Id === seen.primaryIpv4Id &&
    stored.primaryIpv6Id === seen.primaryIpv6Id
  );
}

export async function recordIssueVmAllocation(
  store: Db,
  input: Claim & { identity: VmAllocationIdentity },
): Promise<boolean> {
  const { provider } = input;
  if (!validIdentity(input.identity, provider)) return false;
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (vm === null || vm.provider !== provider || vm.generation !== input.generation) return false;
    const creating =
      vm.state === "creating" &&
      vm.operation === "create" &&
      vm.want === "awake" &&
      vm.releasedAt == null &&
      vm.deadlineAt !== null &&
      vm.deadlineAt > input.now;
    const deleting =
      vm.state === "deleting" &&
      vm.operation === null &&
      vm.deadlineAt !== null &&
      vm.deadlineAt > input.now;
    if (!creating && !deleting) return false;
    const allocation = yield* vmAllocationForUpdateSteps(q, input.vmId);
    if (allocation === null || allocation.endedAt !== null || input.now < allocation.startedAt)
      return false;
    if (creating && allocation.generation !== input.generation) return false;
    if (allocation.serverId !== null) return identityMatches(allocation, input.identity);
    yield* attachVmAllocationSteps(q, input.vmId, input.identity);
    return true;
  });
}

// Security: Issued by trusted provider reconciliation, never by a caller or a runner.
export type VmAllocationCleanup =
  | ({ kind: "deleted" } & VmAllocationIdentity)
  | { kind: "not_allocated" };

export async function finishIssueVmAllocation(
  store: Db,
  input: Claim & { proof: VmAllocationCleanup },
): Promise<boolean> {
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (
      vm === null ||
      vm.generation !== input.generation ||
      vm.provider !== input.provider ||
      vm.state !== "deleting" ||
      vm.operation !== null ||
      vm.deadlineAt === null ||
      vm.deadlineAt <= input.now
    )
      return false;
    const allocation = yield* vmAllocationForUpdateSteps(q, input.vmId);
    if (allocation === null || input.now < allocation.startedAt) return false;
    const matches =
      input.proof.kind === "deleted"
        ? validIdentity(input.proof, vm.provider) && identityMatches(allocation, input.proof)
        : allocation.serverId === null;
    if (!matches) return false;
    if (allocation.endedAt !== null) return allocation.cleanup === input.proof.kind;
    yield* endVmAllocationSteps(q, input.vmId, {
      endedAt: input.now,
      cleanup: input.proof.kind,
    });
    return true;
  });
}

export async function vmAllocationChecks(
  store: Db,
  available: readonly string[],
  workspaceId?: string,
) {
  const rows = await store.run((q) => openVmAllocationsSteps(q, undefined, workspaceId));
  return rows
    .filter((row) => !available.includes(row.provider))
    .map(({ provider, name }) => ({
      name: `VM plugin ${provider}`,
      ok: false,
      detail: `The plugin for server ${name} is missing. Billing remains open. Restore the provider to confirm deletion.`,
    }));
}
