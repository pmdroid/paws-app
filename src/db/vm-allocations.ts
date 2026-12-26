import { and, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { Q } from "./db";

export function* lockVmAllocationBudgetSteps(q: Q, workspaceId: string) {
  const key = JSON.stringify(["hetzner-allocation-budget", workspaceId]);
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* vmAllocationForUpdateSteps(q: Q, vmId: string) {
  const t = q.t.hetznerAllocation;
  return (yield* q.one(q.orm.select().from(t).where(eq(t.vmId, vmId)).for("update"))) ?? null;
}

export function* openVmAllocationSteps(
  q: Q,
  input: {
    vmId: string;
    generation: number;
    installationId: string;
    serverType: string;
    location: string;
    hourlyUsdMicros: number;
    startedAt: number;
  },
) {
  const t = q.t.hetznerAllocation;
  const rows = yield* q.all(
    q.orm.insert(t).values(input).onConflictDoNothing().returning({ vmId: t.vmId }),
  );
  return rows.length === 1;
}

export function* openVmAllocationsSteps(q: Q, provider?: string, workspaceId?: string) {
  const { hetznerAllocation: a, issueVm: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        provider: v.provider,
        vmId: v.id,
        name: a.serverType,
        installation: a.installationId,
        startedAt: a.startedAt,
      })
      .from(a)
      .innerJoin(v, eq(v.id, a.vmId))
      .where(
        and(
          isNull(a.endedAt),
          provider === undefined ? undefined : eq(v.provider, provider),
          workspaceId === undefined ? undefined : eq(v.workspaceId, workspaceId),
        ),
      ),
  );
  return rows.map((row) => ({
    ...row,
    name: row.provider === "hetzner" ? "paws-" + row.vmId.toLowerCase() : row.name,
  }));
}

export function* hasOpenHetznerAllocationSteps(q: Q) {
  return (yield* openVmAllocationsSteps(q, "hetzner")).length > 0;
}

export type VmAllocationIdentity = {
  serverId: string;
  primaryIpv4Id: string;
  primaryIpv6Id: string;
};

export function* attachVmAllocationSteps(q: Q, vmId: string, identity: VmAllocationIdentity) {
  const t = q.t.hetznerAllocation;
  yield* q.exec(q.orm.update(t).set(identity).where(eq(t.vmId, vmId)));
}

export function* endVmAllocationSteps(
  q: Q,
  vmId: string,
  input: { endedAt: number; cleanup: "deleted" | "not_allocated" },
) {
  const t = q.t.hetznerAllocation;
  yield* q.exec(q.orm.update(t).set(input).where(eq(t.vmId, vmId)));
}

export function* vmAllocationIntervalsSteps(
  q: Q,
  input: { workspaceId: string; from: number; to: number },
) {
  const { hetznerAllocation: a, issueVm: v } = q.t;
  return yield* q.all(
    q.orm
      .select({
        startedAt: a.startedAt,
        endedAt: a.endedAt,
        hourlyUsdMicros: a.hourlyUsdMicros,
        cleanup: a.cleanup,
      })
      .from(a)
      .innerJoin(v, eq(v.id, a.vmId))
      .where(
        and(
          eq(v.workspaceId, input.workspaceId),
          lte(a.startedAt, input.to),
          or(isNull(a.endedAt), gte(a.endedAt, input.from)),
        ),
      ),
  );
}
