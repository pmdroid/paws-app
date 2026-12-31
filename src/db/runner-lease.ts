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
import { ownerGoneSteps } from "./instances";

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

type InstanceSpan = { id: string; startedAt: number; heartbeatAt: number };

function ownerDowntime(
  spans: readonly InstanceSpan[],
  owner: string,
  self: string | undefined,
  now: number,
): { aliveAt: number; until: number } | null {
  let aliveAt = spans.find((span) => span.id === owner)?.heartbeatAt;
  if (aliveAt === undefined) return null;
  const others = spans
    .filter((span) => span.id !== owner)
    .map((span) => (span.id === self ? { ...span, heartbeatAt: now } : span));
  for (let extended = true; extended;) {
    extended = false;
    for (const span of others)
      if (span.startedAt <= aliveAt && span.heartbeatAt > aliveAt) {
        aliveAt = span.heartbeatAt;
        extended = true;
      }
  }
  let uncovered = 0;
  let coveredTo = aliveAt;
  const later = others
    .filter((span) => span.startedAt > aliveAt && span.startedAt < now)
    .sort((a, b) => a.startedAt - b.startedAt);
  for (const span of later) {
    uncovered += Math.max(0, span.startedAt - coveredTo);
    coveredTo = Math.max(coveredTo, Math.min(span.heartbeatAt, now));
  }
  uncovered += Math.max(0, now - coveredTo);
  return uncovered > 0 ? { aliveAt, until: aliveAt + uncovered } : null;
}

/* Invariant: The part of the time since then in which no control plane was alive to take an answer. */
export function* timeWithoutPawsSteps(q: Q, since: number, now: number): Steps<number> {
  const { instance } = q.t;
  const spans = yield* q.all(
    q.orm
      .select({ startedAt: instance.startedAt, heartbeatAt: instance.heartbeatAt })
      .from(instance)
      .orderBy(instance.startedAt),
  );
  const newest = Math.max(...spans.map((span) => span.heartbeatAt));
  let covered = since;
  let without = 0;
  for (const span of spans) {
    const until = span.heartbeatAt === newest ? now : Math.min(span.heartbeatAt, now);
    if (until <= covered) continue;
    without += Math.max(0, span.startedAt - covered);
    covered = until;
  }
  return without;
}

/* Why: When `self` takes over the runs of gone instances, move the lease of their open runner
 * work forward by the time no instance was alive, so that downtime does not count against it. The
 * downtime is the time no instance was alive between the owning instance's last heartbeat, or the
 * end of instances alive since without a break, and the takeover; it is none when another
 * instance was alive throughout. Work without an owner counts the newest other instance as its
 * owner. The new deadline is `creditedLeaseUntil`, capped by `budgetMs` and by each command's
 * `expiresAt`. Work the runner gave up on stays given up: a row with a result, an acknowledged
 * cancel, or a lease already past the grace when its owner was last alive is not extended. Run
 * inside the transaction that takes the runs over.
 */
export function* shiftRunnerLeasesForDowntimeSteps(
  q: Q,
  now: number,
  budgetMs = RUNNER_OFFLINE_BUDGET_MS,
  self?: string,
) {
  const { instance, runner, runnerCommand, runnerWork, run } = q.t;
  const hosts = yield* q.all(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(and(isNull(runner.revokedAt), ne(runner.status, "revoked"))),
  );
  const eligible = new Set(hosts.map((host) => host.id));
  if (eligible.size === 0) return;
  const open = yield* q.all(
    q.orm
      .select({
        runId: runnerWork.runId,
        runnerId: runnerWork.runnerId,
        leaseUntil: runnerWork.leaseUntil,
        expiresAt: runnerCommand.expiresAt,
        owner: run.ownerInstance,
      })
      .from(runnerWork)
      .innerJoin(runnerCommand, eq(runnerCommand.id, runnerWork.commandId))
      .leftJoin(run, eq(run.id, runnerWork.runId))
      .where(and(isNull(runnerWork.endedAt), unsettledRunnerWork(q))),
  );
  const rows = open.filter((row) => eligible.has(row.runnerId));
  if (rows.length === 0) return;
  const spans: InstanceSpan[] = yield* q.all(
    q.orm
      .select({ id: instance.id, startedAt: instance.startedAt, heartbeatAt: instance.heartbeatAt })
      .from(instance),
  );
  const gone = self === undefined ? () => true : yield* ownerGoneSteps(q, self, now);
  const newest = spans
    .filter((span) => span.id !== self)
    .reduce<InstanceSpan | null>((a, b) => (a && a.heartbeatAt >= b.heartbeatAt ? a : b), null);
  for (const row of rows) {
    const owner = row.owner ?? newest?.id;
    if (owner === undefined || !gone(owner)) continue;
    const down = ownerDowntime(spans, owner, self, now);
    if (down === null) continue;
    const leaseUntil = creditedLeaseUntil({
      leaseUntil: row.leaseUntil,
      expiresAt: row.expiresAt,
      aliveAt: down.aliveAt,
      now: down.until,
      budgetMs,
      skewMs: PAWS_ALIVE_LEASE_SKEW_MS,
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
