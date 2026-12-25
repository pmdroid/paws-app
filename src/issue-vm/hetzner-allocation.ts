import {
  attachHetznerAllocationSteps,
  endHetznerAllocationSteps,
  hetznerAllocationForUpdateSteps,
  lockHetznerAllocationBudgetSteps,
  lockIssueVmSteps,
  openHetznerAllocationSteps,
  type Db,
  type Q,
  type Steps,
  type HetznerAllocationIdentity,
} from "../db";
import { issueVmSpendSteps } from "./spend";

const MICRO = 1_000_000;
const VALID_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER_ID = /^[1-9][0-9]{0,18}$/;

// Security: Never take this spending limit from repository YAML.
export type HetznerAllocationQuote = {
  currency: "USD";
  location: string;
  serverType: string;
  serverHourlyUsdMicros: number;
  primaryIpv4HourlyUsdMicros: number;
  hourlyCeilingUsdMicros: number;
  expiresAt: number;
};

type Claim = { vmId: string; generation: number; now: number };
type Request = Claim & {
  installationId: string;
  serverType: string;
  location: string;
  quote: HetznerAllocationQuote;
  /* Invariant: False once an admin saved other Hetzner settings than this process runs with. */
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
        | "already_reserved";
    };

function approvedRate(input: Request) {
  const { quote, now } = input;
  if (
    !VALID_KEY.test(input.installationId) ||
    !VALID_KEY.test(input.serverType) ||
    !VALID_KEY.test(input.location) ||
    quote.currency !== "USD" ||
    quote.serverType !== input.serverType ||
    quote.location !== input.location ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(quote.expiresAt) ||
    quote.expiresAt <= now ||
    ![
      quote.serverHourlyUsdMicros,
      quote.primaryIpv4HourlyUsdMicros,
      quote.hourlyCeilingUsdMicros,
    ].every((price) => Number.isSafeInteger(price) && price > 0)
  )
    return null;
  const total = quote.serverHourlyUsdMicros + quote.primaryIpv4HourlyUsdMicros;
  return Number.isSafeInteger(total) && total <= quote.hourlyCeilingUsdMicros ? total : null;
}

/* Invariant: Reserve the fixed server + IPv4 price before the provider request. Duplicate calls
 * never authorize another create. An uncertain create holds the slot until reconciliation proves
 * exact cleanup. This avoids accidentally paying for multiple resources under a one-VM canary.
 */
export async function reserveHetznerIssueVmAllocation(
  store: Db,
  input: Request,
): Promise<ReservationResult> {
  const rate = approvedRate(input);
  if (rate === null) return { ok: false, reason: "invalid_quote" };
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (
      vm === null ||
      String(vm.provider) !== "hetzner" ||
      vm.generation !== input.generation ||
      vm.state !== "creating" ||
      vm.operation !== "create" ||
      vm.want !== "awake" ||
      vm.releasedAt != null ||
      vm.deadlineAt === null ||
      vm.deadlineAt <= input.now
    )
      return { ok: false, reason: "stale_claim" };
    yield* lockHetznerAllocationBudgetSteps(q, vm.workspaceId);
    if ((yield* hetznerAllocationForUpdateSteps(q, input.vmId)) !== null)
      return { ok: false, reason: "already_reserved" };
    if (input.settingsCurrent && !(yield* input.settingsCurrent(q)))
      return { ok: false, reason: "settings_changed" };
    const spend = yield* issueVmSpendSteps(q, { workspaceId: vm.workspaceId, at: input.now });
    if (spend.spentUsd === null) return { ok: false, reason: "monthly_limit" };
    const remaining =
      Math.floor(spend.monthlyLimitUsd * MICRO) - Math.round(spend.spentUsd * MICRO);
    if (rate > remaining) return { ok: false, reason: "monthly_limit" };
    if (
      !(yield* openHetznerAllocationSteps(q, {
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

function validIdentity(identity: HetznerAllocationIdentity) {
  return (
    [identity.serverId, identity.primaryIpv4Id, identity.primaryIpv6Id].every((id) =>
      PROVIDER_ID.test(id),
    ) && identity.primaryIpv4Id !== identity.primaryIpv6Id
  );
}

function identityMatches(
  stored: { serverId: string | null; primaryIpv4Id: string | null; primaryIpv6Id: string | null },
  seen: HetznerAllocationIdentity,
) {
  return (
    stored.serverId === seen.serverId &&
    stored.primaryIpv4Id === seen.primaryIpv4Id &&
    stored.primaryIpv6Id === seen.primaryIpv6Id
  );
}

export async function recordHetznerIssueVmAllocation(
  store: Db,
  input: Claim & { identity: HetznerAllocationIdentity },
): Promise<boolean> {
  if (!validIdentity(input.identity)) return false;
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (vm === null || vm.generation !== input.generation) return false;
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
    const allocation = yield* hetznerAllocationForUpdateSteps(q, input.vmId);
    if (allocation === null || allocation.endedAt !== null || input.now < allocation.startedAt)
      return false;
    if (creating && allocation.generation !== input.generation) return false;
    if (allocation.serverId !== null) return identityMatches(allocation, input.identity);
    yield* attachHetznerAllocationSteps(q, input.vmId, input.identity);
    return true;
  });
}

// Security: Issued by trusted provider reconciliation, never by a caller or a runner.
export type HetznerAllocationCleanup =
  | ({ kind: "deleted" } & HetznerAllocationIdentity)
  | { kind: "not_allocated" };

export async function finishHetznerIssueVmAllocation(
  store: Db,
  input: Claim & { proof: HetznerAllocationCleanup },
): Promise<boolean> {
  return store.transaction(function* (q) {
    const vm = yield* lockIssueVmSteps(q, input.vmId);
    if (
      vm === null ||
      vm.generation !== input.generation ||
      vm.state !== "deleting" ||
      vm.operation !== null ||
      vm.deadlineAt === null ||
      vm.deadlineAt <= input.now
    )
      return false;
    const allocation = yield* hetznerAllocationForUpdateSteps(q, input.vmId);
    if (allocation === null || input.now < allocation.startedAt) return false;
    const matches =
      input.proof.kind === "deleted"
        ? validIdentity(input.proof) && identityMatches(allocation, input.proof)
        : allocation.serverId === null;
    if (!matches) return false;
    if (allocation.endedAt !== null) return allocation.cleanup === input.proof.kind;
    yield* endHetznerAllocationSteps(q, input.vmId, {
      endedAt: input.now,
      cleanup: input.proof.kind,
    });
    return true;
  });
}
