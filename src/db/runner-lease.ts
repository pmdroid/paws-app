import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  creditedLeaseUntil,
  PAWS_ALIVE_LEASE_SKEW_MS,
  RUNNER_LEASE_GRACE_MS,
  RUNNER_OFFLINE_BUDGET_MS,
} from "../runner-protocol";
import { type Q, type Db, type Steps } from "./db";
import { INSTANCE_DEAD_MS } from "./instances";

export { PAWS_ALIVE_LEASE_SKEW_MS };
export const RUNNER_ONLINE_MS = 60_000;

export function runnerLeaseCutoff(now: number): number {
  return now - RUNNER_LEASE_GRACE_MS;
}

export function runnerLeaseLive(leaseUntil: number, now: number): boolean {
  return leaseUntil > runnerLeaseCutoff(now);
}

export function* endRevokedRunnerAuthoritySteps(q: Q, now: number) {
  const { runner, runnerWork } = q.t;
  const cutoff = runnerLeaseCutoff(now);
  yield* q.exec(
    q.orm
      .update(runnerWork)
      .set({ leaseUntil: cutoff })
      .where(
        and(
          isNull(runnerWork.endedAt),
          gt(runnerWork.leaseUntil, cutoff),
          inArray(
            runnerWork.runnerId,
            q.orm
              .select({ id: runner.id })
              .from(runner)
              .where(or(isNotNull(runner.revokedAt), eq(runner.status, "revoked"))),
          ),
        ),
      ),
  );
}

function currentResult(q: Q) {
  const { runnerResult, runnerWork } = q.t;
  return q.orm
    .select({ one: sql`1` })
    .from(runnerResult)
    .where(
      and(
        eq(runnerResult.runId, runnerWork.runId),
        eq(runnerResult.generation, runnerWork.generation),
        eq(runnerResult.commandId, runnerWork.commandId),
      ),
    );
}

function unsettledRunnerWork(q: Q) {
  const { runnerCommand, runnerWork } = q.t;
  return and(
    notExists(currentResult(q)),
    notExists(
      q.orm
        .select({ one: sql`1` })
        .from(runnerCommand)
        .where(
          and(
            eq(runnerCommand.runId, runnerWork.runId),
            eq(runnerCommand.generation, runnerWork.generation),
            eq(runnerCommand.runnerId, runnerWork.runnerId),
            eq(runnerCommand.kind, "cancel"),
            isNotNull(runnerCommand.acknowledgedAt),
          ),
        ),
    ),
  );
}

export function* runnerWorkSettledSteps(q: Q, runId: string, now: number) {
  const { runnerWork } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runnerWork)
      .where(
        and(
          eq(runnerWork.runId, runId),
          isNull(runnerWork.endedAt),
          gt(runnerWork.leaseUntil, runnerLeaseCutoff(now)),
          unsettledRunnerWork(q),
        ),
      ),
  );
  return row === undefined;
}

export async function runnerWorkSettled(store: Db, runId: string, now: number): Promise<boolean> {
  return store.run((q) => runnerWorkSettledSteps(q, runId, now));
}

/* Invariant: The times in which no control plane was alive, oldest first. The newest one counts as alive. */
function* gapsSteps(q: Q, now: number): Steps<{ from: number; until: number }[]> {
  const { instance } = q.t;
  const spans = yield* q.all(
    q.orm
      .select({
        startedAt: instance.startedAt,
        heartbeatAt: instance.heartbeatAt,
        stoppedAt: instance.stoppedAt,
      })
      .from(instance)
      .orderBy(instance.startedAt),
  );
  const newest = Math.max(...spans.map((span) => span.heartbeatAt));
  const gaps: { from: number; until: number }[] = [];
  let covered: number | null = null;
  for (const { startedAt, heartbeatAt, stoppedAt } of spans) {
    const alive =
      heartbeatAt === newest || (stoppedAt === null && heartbeatAt > now - INSTANCE_DEAD_MS);
    if (covered !== null && startedAt > covered) gaps.push({ from: covered, until: startedAt });
    covered = Math.max(covered ?? 0, alive ? now : Math.min(heartbeatAt, now));
  }
  return gaps;
}

/* Invariant: The part of the time since then in which no control plane was alive to take an answer. */
export function* timeWithoutPawsSteps(q: Q, since: number, now: number): Steps<number> {
  let without = 0;
  for (const { from, until } of yield* gapsSteps(q, now))
    without += Math.max(0, Math.min(until, now) - Math.max(from, since));
  return without;
}

/* Why: The runner could not renew its lease while no control plane was alive, so that time does not count against it.
 * The new deadline is `creditedLeaseUntil`, capped by `budgetMs` and by each command's `expiresAt`. A lease that was
 * renewed after such a gap doesn't get it again. Work the runner gave up on stays given up: a row with a result, an
 * acknowledged cancel, or a lease that was past its grace when Paws was last alive.
 */
export function* shiftRunnerLeasesForDowntimeSteps(
  q: Q,
  now: number,
  budgetMs = RUNNER_OFFLINE_BUDGET_MS,
): Steps<void> {
  const gaps = yield* gapsSteps(q, now);
  if (gaps.length === 0) return;
  const { runner, runnerCommand, runnerWork } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        runId: runnerWork.runId,
        leaseUntil: runnerWork.leaseUntil,
        expiresAt: runnerCommand.expiresAt,
      })
      .from(runnerWork)
      .innerJoin(runnerCommand, eq(runnerCommand.id, runnerWork.commandId))
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .where(
        and(
          isNull(runnerWork.endedAt),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
          unsettledRunnerWork(q),
        ),
      ),
  );
  for (const row of rows) {
    const missed = gaps.filter(({ from }) => from >= row.leaseUntil - PAWS_ALIVE_LEASE_SKEW_MS);
    if (missed.length === 0) continue;
    const aliveAt = missed[0]!.from;
    const down = missed.reduce((sum, { from, until }) => sum + until - from, 0);
    const leaseUntil = creditedLeaseUntil({
      ...{ leaseUntil: row.leaseUntil, expiresAt: row.expiresAt, aliveAt },
      ...{ now: aliveAt + down, budgetMs, skewMs: PAWS_ALIVE_LEASE_SKEW_MS },
    });
    if (leaseUntil !== row.leaseUntil)
      yield* q.exec(
        q.orm.update(runnerWork).set({ leaseUntil }).where(eq(runnerWork.runId, row.runId)),
      );
  }
}

export function* runnerHoldsRunWorkSteps(
  q: Q,
  runId: string,
  now: number,
  cancelled = false,
  eventSince?: number,
) {
  const { runnerWork, runnerEvent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runnerWork)
      .where(
        and(
          eq(runnerWork.runId, runId),
          isNull(runnerWork.endedAt),
          eventSince === undefined
            ? undefined
            : exists(
                q.orm
                  .select({ one: sql`1` })
                  .from(runnerEvent)
                  .where(
                    and(
                      eq(runnerEvent.runId, runnerWork.runId),
                      eq(runnerEvent.generation, runnerWork.generation),
                      gt(runnerEvent.receivedAt, eventSince),
                    ),
                  ),
              ),
          or(
            gt(runnerWork.leaseUntil, runnerLeaseCutoff(now)),
            cancelled ? undefined : exists(currentResult(q)),
          ),
        ),
      ),
  );
  return row !== undefined;
}

export async function runnerHoldsRunWork(
  store: Db,
  runId: string,
  now: number,
  cancelled = false,
): Promise<boolean> {
  return store.run((q) => runnerHoldsRunWorkSteps(q, runId, now, cancelled));
}

export function* runnerWorkHasResultSteps(q: Q, runId: string) {
  const { runnerWork } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runnerWork)
      .where(
        and(eq(runnerWork.runId, runId), isNull(runnerWork.endedAt), exists(currentResult(q))),
      ),
  );
  return row !== undefined;
}

export async function runnerWorkHasResult(store: Db, runId: string): Promise<boolean> {
  return store.run((q) => runnerWorkHasResultSteps(q, runId));
}
