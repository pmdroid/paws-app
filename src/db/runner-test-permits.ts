import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { runnerLeaseCutoff, runnerWorkSettledSteps } from "./runner-lease";

export const TEST_PERMIT_TTL_MS = 10 * 60_000;

export type TestPermit =
  | { granted: true }
  | { granted: false; holder: string | null; requestedAt: number };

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

type PermitRequest = { runId: string; runnerId: string; now: number };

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
  yield* q.exec(
    q.orm
      .insert(permit)
      .values({ runId: input.runId, runnerId: input.runnerId, requestedAt, expiresAt })
      .onConflictDoUpdate({
        target: permit.runId,
        set: {
          runnerId: input.runnerId,
          requestedAt,
          expiresAt,
          ...(own ? {} : { grantedAt: null }),
        },
      }),
  );
  const holder = live.find((row) => row.grantedAt !== null);
  if (holder?.runId === input.runId) return { granted: true };
  if (holder) return { granted: false, holder: holder.runId, requestedAt };
  if ((live[0]?.runId ?? input.runId) !== input.runId)
    return { granted: false, holder: null, requestedAt };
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
