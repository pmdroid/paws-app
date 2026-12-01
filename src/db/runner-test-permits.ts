import { and, asc, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { runnerLeaseCutoff, runnerWorkSettledSteps } from "./runner-lease";

export const TEST_PERMIT_TTL_MS = 10 * 60_000;

export type TestCapacity = { cpus: number; memoryGb: number };

export type TestPermit =
  | { granted: true }
  | { granted: false; holder: string | null; requestedAt: number; oversize?: TestCapacity | null };

const total = (rows: readonly TestCapacity[], from: TestCapacity = { cpus: 0, memoryGb: 0 }) =>
  rows.reduce(
    (sum, row) => ({ cpus: sum.cpus + row.cpus, memoryGb: sum.memoryGb + row.memoryGb }),
    from,
  );

const fits = (need: TestCapacity, capacity: TestCapacity) =>
  need.cpus <= capacity.cpus && need.memoryGb <= capacity.memoryGb;

export function* runnerTestCapacitySteps(
  q: Q,
  runnerId: string,
): Steps<TestCapacity & { override: TestCapacity | null }> {
  const { runner, runnerHostStatus: host } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        cpus: runner.testCpus,
        memoryGb: runner.testMemoryGb,
        cpuCount: host.cpuCount,
        memoryBytes: host.memoryTotalBytes,
      })
      .from(runner)
      .leftJoin(host, eq(host.runnerId, runner.id))
      .where(eq(runner.id, runnerId)),
  );
  const override =
    row?.cpus != null && row.memoryGb != null ? { cpus: row.cpus, memoryGb: row.memoryGb } : null;
  const cpus = row?.cpuCount == null ? 4 : Math.max(0, row.cpuCount - 2);
  const memoryGb =
    row?.memoryBytes == null
      ? 8
      : Math.max(0, Math.floor((row.memoryBytes / 1024 ** 3 - 4) * 10) / 10);
  return { ...(override ?? { cpus, memoryGb }), override };
}

export function* setRunnerTestCapacitySteps(q: Q, runnerId: string, value: TestCapacity | null) {
  const { runner } = q.t;
  yield* q.exec(
    q.orm
      .update(runner)
      .set({ testCpus: value?.cpus ?? null, testMemoryGb: value?.memoryGb ?? null })
      .where(eq(runner.id, runnerId)),
  );
}

export function* runnerTestLaneSteps(q: Q, runnerId: string) {
  const { runnerTestPermit: permit } = q.t;
  const granted = yield* q.all(
    q.orm
      .select({ cpus: permit.cpus, memoryGb: permit.memoryGb })
      .from(permit)
      .where(and(eq(permit.runnerId, runnerId), isNotNull(permit.grantedAt))),
  );
  return { ...total(granted), capacity: yield* runnerTestCapacitySteps(q, runnerId) };
}

function* leaseLostSteps(q: Q, runId: string, now: number): Steps<boolean> {
  const { runnerWork } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runId: runnerWork.runId })
      .from(runnerWork)
      .where(
        and(
          eq(runnerWork.runId, runId),
          isNull(runnerWork.endedAt),
          lte(runnerWork.leaseUntil, runnerLeaseCutoff(now)),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

type PermitRequest = {
  runId: string;
  runnerId: string;
  now: number;
  cpus?: number;
  memoryGb?: number;
};

export function* takeTestPermitSteps(q: Q, input: PermitRequest): Steps<TestPermit> {
  const { runner, runnerTestPermit: permit } = q.t;
  yield* q.all(
    q.orm.select({ id: runner.id }).from(runner).where(eq(runner.id, input.runnerId)).for("update"),
  );
  const rows = yield* q.all(
    q.orm
      .select({
        runId: permit.runId,
        requestedAt: permit.requestedAt,
        grantedAt: permit.grantedAt,
        expiresAt: permit.expiresAt,
        cpus: permit.cpus,
        memoryGb: permit.memoryGb,
      })
      .from(permit)
      .where(eq(permit.runnerId, input.runnerId))
      .orderBy(asc(permit.requestedAt), asc(permit.runId)),
  );
  const dead: typeof rows = [];
  for (const row of rows)
    if (
      row.runId !== input.runId &&
      (yield* runnerWorkSettledSteps(q, row.runId, input.now)) &&
      (row.expiresAt <= input.now || (yield* leaseLostSteps(q, row.runId, input.now)))
    )
      dead.push(row);
  if (dead.length > 0)
    yield* q.exec(
      q.orm.delete(permit).where(
        inArray(
          permit.runId,
          dead.map((row) => row.runId),
        ),
      ),
    );
  const live = rows.filter((row) => !dead.includes(row));
  const own = live.find((row) => row.runId === input.runId);
  const requestedAt = own?.requestedAt ?? input.now;
  const expiresAt = input.now + TEST_PERMIT_TTL_MS;
  const need = { cpus: input.cpus ?? 4, memoryGb: input.memoryGb ?? 8 };
  yield* q.exec(
    q.orm
      .insert(permit)
      .values({ runId: input.runId, runnerId: input.runnerId, requestedAt, expiresAt, ...need })
      .onConflictDoUpdate({
        target: permit.runId,
        set: {
          runnerId: input.runnerId,
          requestedAt,
          expiresAt,
          ...need,
          ...(own ? {} : { grantedAt: null }),
        },
      }),
  );
  if (own?.grantedAt != null) return { granted: true };
  const granted = live.filter((row) => row.grantedAt !== null);
  const capacity = yield* runnerTestCapacitySteps(q, input.runnerId);
  const oversize = fits(need, capacity)
    ? null
    : { cpus: capacity.cpus, memoryGb: capacity.memoryGb };
  const first = live.find((row) => row.grantedAt === null)?.runId ?? input.runId;
  if (first !== input.runId || (granted.length > 0 && !fits(total(granted, need), capacity)))
    return { granted: false, holder: granted[0]?.runId ?? null, requestedAt, oversize };
  yield* q.exec(
    q.orm.update(permit).set({ grantedAt: input.now }).where(eq(permit.runId, input.runId)),
  );
  return { granted: true };
}

export function takeTestPermit(db: Db, input: PermitRequest): Promise<TestPermit> {
  return db.transaction((q) => takeTestPermitSteps(q, input));
}

export function* releaseTestPermitSteps(q: Q, runId: string, now: number, done = false) {
  const { runnerTestPermit: permit } = q.t;
  const row = yield* q.one(
    q.orm.select({ grantedAt: permit.grantedAt }).from(permit).where(eq(permit.runId, runId)),
  );
  if (done || row?.grantedAt == null || (yield* runnerWorkSettledSteps(q, runId, now)))
    yield* q.exec(q.orm.delete(permit).where(eq(permit.runId, runId)));
  else yield* q.exec(q.orm.update(permit).set({ expiresAt: now }).where(eq(permit.runId, runId)));
}

export function releaseTestPermit(db: Db, runId: string, now: number, done = false): Promise<void> {
  return db.transaction((q) => releaseTestPermitSteps(q, runId, now, done));
}
