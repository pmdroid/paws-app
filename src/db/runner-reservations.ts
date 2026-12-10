import { and, eq, exists, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db, Q } from "./db";
import { INSTANCE_DEAD_MS, ownerGoneSteps } from "./instances";
import { planningRunSql } from "./runner-capacity";

export const RUNNER_RESERVATION_MS = 120_000;

type Reservation = { runId: string; runnerId: string; instanceId: string; now: number };

export function* clearAbandonedRunnerReservationsSteps(q: Q, now: number, self?: string) {
  const { runnerReservation } = q.t;
  const owners = yield* q.all(
    q.orm.selectDistinct({ id: runnerReservation.instanceId }).from(runnerReservation),
  );
  if (!owners.length) return;
  const gone = yield* ownerGoneSteps(q, self, now);
  const abandoned = owners.map(({ id }) => id).filter(gone);
  if (abandoned.length) {
    yield* q.transaction(function* (tx) {
      const locked = yield* tx.all(
        tx.orm
          .select({ runId: runnerReservation.runId, owner: runnerReservation.instanceId })
          .from(runnerReservation)
          .where(inArray(runnerReservation.instanceId, abandoned))
          .orderBy(runnerReservation.runId)
          .for("update"),
      );
      const stillGone = yield* ownerGoneSteps(tx, self, now);
      yield* tx.exec(
        tx.orm.delete(runnerReservation).where(
          inArray(
            runnerReservation.runId,
            locked.filter(({ owner }) => stillGone(owner)).map(({ runId }) => runId),
          ),
        ),
      );
    });
  }
  yield* q.exec(q.orm.delete(runnerReservation).where(lte(runnerReservation.expiresAt, now)));
}

function liveOwner(q: Q, instanceId: string, now: number) {
  const { instance } = q.t;
  return q.orm
    .select({ id: instance.id })
    .from(instance)
    .where(
      and(
        eq(instance.id, instanceId),
        isNull(instance.stoppedAt),
        gt(instance.heartbeatAt, now - INSTANCE_DEAD_MS),
      ),
    );
}

function ownedClaim(q: Q, runId: string, instanceId: string, now: number) {
  const { runnerReservation: claim } = q.t;
  return and(
    eq(claim.runId, runId),
    eq(claim.instanceId, instanceId),
    gt(claim.expiresAt, now),
    exists(liveOwner(q, instanceId, now)),
  );
}

export function* lockRunnerReservationSteps(q: Q, runId: string, instanceId: string, now: number) {
  const { runnerReservation: claim } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ runId: claim.runId })
      .from(claim)
      .where(ownedClaim(q, runId, instanceId, now))
      .for("update"),
  );
  return row !== undefined;
}

export function* renewRunnerReservationSteps(q: Q, runId: string, instanceId: string, now: number) {
  const { runnerReservation: claim } = q.t;
  const row = yield* q.one(
    q.orm
      .update(claim)
      .set({ expiresAt: sql`greatest(${claim.expiresAt}, ${now + RUNNER_RESERVATION_MS})` })
      .where(ownedClaim(q, runId, instanceId, now))
      .returning({ runId: claim.runId }),
  );
  return row !== undefined;
}

export function* reserveRunnerSlotSteps(q: Q, input: Reservation) {
  const { runnerReservation } = q.t;
  const row = {
    runId: input.runId,
    runnerId: input.runnerId,
    instanceId: input.instanceId,
    expiresAt: input.now + RUNNER_RESERVATION_MS,
  };
  yield* clearAbandonedRunnerReservationsSteps(q, input.now, input.instanceId);
  if (!(yield* q.one(liveOwner(q, input.instanceId, input.now)))) return false;
  const taken = yield* q.all(
    q.orm
      .insert(runnerReservation)
      .values(row)
      .onConflictDoNothing()
      .returning({ runId: runnerReservation.runId }),
  );
  return taken.length > 0;
}

export function reserveRunnerSlot(db: Db, input: Reservation): Promise<boolean> {
  return db.transaction((q) => reserveRunnerSlotSteps(q, input));
}

export function* releaseRunnerReservationSteps(q: Q, runId: string, instanceId: string) {
  const { runnerReservation } = q.t;
  yield* q.exec(
    q.orm
      .delete(runnerReservation)
      .where(and(eq(runnerReservation.runId, runId), eq(runnerReservation.instanceId, instanceId))),
  );
}

export function releaseRunnerReservation(db: Db, runId: string, instanceId: string): Promise<void> {
  return db.run((q) => releaseRunnerReservationSteps(q, runId, instanceId));
}

export function* runnerReservationHolderSteps(q: Q, runId: string, now: number, self?: string) {
  yield* clearAbandonedRunnerReservationsSteps(q, now, self);
  const { runnerReservation } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ instanceId: runnerReservation.instanceId })
      .from(runnerReservation)
      .where(and(eq(runnerReservation.runId, runId), gt(runnerReservation.expiresAt, now))),
  );
  return row?.instanceId ?? null;
}

export function runnerReservationHolder(
  db: Db,
  runId: string,
  now: number,
  self?: string,
): Promise<string | null> {
  return db.run((q) => runnerReservationHolderSteps(q, runId, now, self));
}

export function* unassignedRunnerReservationsSteps(
  q: Q,
  now: number,
  exceptInstanceId: string | null,
  excludeRunId = "",
) {
  const { runnerReservation } = q.t;
  yield* clearAbandonedRunnerReservationsSteps(q, now, exceptInstanceId ?? undefined);
  const rows = yield* q.all(
    q.orm
      .select({
        runnerId: runnerReservation.runnerId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(runnerReservation)
      .where(
        and(
          gt(runnerReservation.expiresAt, now),
          ne(runnerReservation.runId, excludeRunId),
          exceptInstanceId === null
            ? undefined
            : ne(runnerReservation.instanceId, exceptInstanceId),
          sql`NOT EXISTS(SELECT 1 FROM runner_work w WHERE w.run_id=runner_reservation.run_id
            AND w.runner_id=runner_reservation.runner_id)`,
          sql`NOT ${planningRunSql(sql`runner_reservation.run_id`)}`,
        ),
      )
      .groupBy(runnerReservation.runnerId),
  );
  return new Map(rows.map((row) => [row.runnerId, row.count]));
}

export function unassignedRunnerReservations(
  db: Db,
  now: number,
  exceptInstanceId: string | null,
  excludeRunId = "",
): Promise<Map<string, number>> {
  return db.run((q) => unassignedRunnerReservationsSteps(q, now, exceptInstanceId, excludeRunId));
}
