import { and, eq, gt, inArray, isNull, lte, ne, sql, type SQL } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { enqueueJobOnceSteps, jobStatusByKeySteps } from "./jobs";
import { jsonText } from "./json-text";
import { runBundleSteps } from "./run-bundles";
import { runnerResultForCommandSteps } from "./runner-results";
import { closeRunnerTurnWaitSteps } from "./runner-turn-waits";
import { workspaceMemberUsableWhere } from "./workspace";

export function* runnerNameSteps(q: Q, runnerId: string): Steps<string | null> {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm.select({ name: runner.name }).from(runner).where(eq(runner.id, runnerId)),
  );
  return row?.name ?? null;
}

export function* anyActiveRunnerSteps(q: Q): Steps<boolean> {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runner)
      .where(and(eq(runner.status, "active"), isNull(runner.revokedAt)))
      .limit(1),
  );
  return row !== undefined;
}

export function* itemStartedRunnerWorkSteps(q: Q, itemId: string): Steps<boolean> {
  const { runnerExecutionUsage: usage } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(usage)
      .where(and(eq(usage.itemId, itemId), eq(usage.purpose, "work")))
      .limit(1),
  );
  return row !== undefined;
}

export function* onlineMemberRunnersSteps(q: Q, seenAfter: number) {
  const { runner, workspaceMember: member } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: runner.id, workspaceId: runner.workspaceId })
      .from(runner)
      .innerJoin(
        member,
        and(eq(member.workspaceId, runner.workspaceId), eq(member.userId, runner.ownerUserId)),
      )
      .where(
        and(
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          workspaceMemberUsableWhere(member),
          gt(runner.lastSeenAt, seenAfter),
        ),
      )
      .orderBy(sql`${runner.lastSeenAt} DESC`, runner.id),
  );
}

export function* runnerLoadSteps(
  q: Q,
  runnerId: string,
): Steps<{ name: string; load1: number; cpuCount: number } | null> {
  const { runner, runnerHostStatus: host } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ name: runner.name, load1: host.load1, cpuCount: host.cpuCount })
      .from(runner)
      .innerJoin(host, eq(host.runnerId, runner.id))
      .where(eq(runner.id, runnerId)),
  );
  return row && row.load1 !== null && row.cpuCount !== null
    ? { name: row.name, load1: row.load1, cpuCount: row.cpuCount }
    : null;
}

export function* largerRunnerIdsSteps(q: Q, runnerId: string): Steps<string[] | null> {
  const { runner, runnerHostStatus: host } = q.t;
  const memory = yield* q.one(
    q.orm
      .select({ bytes: host.memoryTotalBytes, workspaceId: runner.workspaceId })
      .from(runner)
      .leftJoin(host, eq(host.runnerId, runner.id))
      .where(eq(runner.id, runnerId)),
  );
  if (!memory || memory.bytes === null) return null;
  const rows = yield* q.all(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .innerJoin(host, eq(host.runnerId, runner.id))
      .where(
        and(
          eq(runner.workspaceId, memory.workspaceId),
          ne(runner.id, runnerId),
          gt(host.memoryTotalBytes, memory.bytes),
        ),
      ),
  );
  return rows.map((row) => row.id);
}

export function* workspaceRunnerIdsSteps(q: Q, runnerId: string): Steps<string[]> {
  const { runner } = q.t;
  const owner = yield* q.one(
    q.orm.select({ workspaceId: runner.workspaceId }).from(runner).where(eq(runner.id, runnerId)),
  );
  if (!owner) return [];
  const rows = yield* q.all(
    q.orm.select({ id: runner.id }).from(runner).where(eq(runner.workspaceId, owner.workspaceId)),
  );
  return rows.map((row) => row.id);
}

export function* runnerOnlineSteps(q: Q, runnerId: string, seenAfter: number): Steps<boolean> {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runner)
      .where(
        and(
          eq(runner.id, runnerId),
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          gt(runner.lastSeenAt, seenAfter),
        ),
      ),
  );
  return row !== undefined;
}

export function* leasedRunnerWorkCommandSteps(q: Q, runId: string, leaseCutoff: number) {
  const { runnerWork: w, runnerResult: r } = q.t;
  return yield* runnerWorkCommandSteps(
    q,
    and(
      eq(w.runId, runId),
      isNull(w.endedAt),
      sql`(${w.leaseUntil} > ${leaseCutoff} OR EXISTS (SELECT 1 FROM ${r}
        WHERE ${r.runId} = ${w.runId} AND ${r.generation} = ${w.generation}
        AND ${r.commandId} = ${w.commandId}))`,
    ),
  );
}

function* runnerWorkCommandSteps(q: Q, where: SQL | undefined) {
  const { runnerWork: w, runnerCommand: c } = q.t;
  return yield* q.one(
    q.orm
      .select({
        runnerId: w.runnerId,
        workspaceId: w.workspaceId,
        envelope: jsonText(c.envelope),
        cursor: w.consumedSequence,
        generation: w.generation,
      })
      .from(w)
      .innerJoin(c, eq(c.id, w.commandId))
      .where(where),
  );
}

export function* attachableRunnerWorkCommandSteps(
  q: Q,
  runId: string,
  leaseCutoff: number,
  at: number,
  reopen?: number | null,
) {
  const leased = yield* leasedRunnerWorkCommandSteps(q, runId, leaseCutoff);
  if (leased) return { ...leased, endedAt: null };
  const { runnerWork: w, workItem: i, run: r } = q.t;
  if (reopen != null) {
    const held = yield* q.one(
      q.orm
        .select({ id: i.id })
        .from(i)
        .innerJoin(r, eq(r.id, i.currentRunId))
        .where(
          and(
            eq(i.currentRunId, runId),
            eq(i.state, "running"),
            eq(i.cancelRequested, 0),
            eq(r.status, "active"),
          ),
        )
        .for("update"),
    );
    if (!held) return undefined;
  }
  const work = yield* publicationWorkSteps(q, runId);
  if (!work || !(yield* publicationHoldsWorkSteps(q, work, at))) return undefined;
  if (reopen !== undefined && reopen !== work.endedAt) return undefined;
  if (reopen != null) {
    const reopened = yield* q.all(
      q.orm
        .update(w)
        .set({ endedAt: null, teardownConfirmedAt: null })
        .where(
          and(
            eq(w.runId, runId),
            eq(w.generation, work.generation),
            eq(w.endedAt, reopen),
            work.teardownConfirmedAt === null
              ? isNull(w.teardownConfirmedAt)
              : eq(w.teardownConfirmedAt, work.teardownConfirmedAt),
          ),
        )
        .returning({ runId: w.runId }),
    );
    if (reopened.length === 0) return undefined;
  }
  const row = yield* runnerWorkCommandSteps(
    q,
    and(eq(w.runId, runId), eq(w.generation, work.generation)),
  );
  return row && { ...row, endedAt: reopen === undefined ? work.endedAt : null };
}

export function* publicationHoldsRunSteps(q: Q, runId: string, at: number): Steps<boolean> {
  const work = yield* publicationWorkSteps(q, runId);
  return work !== undefined && (yield* publicationHoldsWorkSteps(q, work, at));
}

type PublicationWork = {
  runId: string;
  generation: number;
  commandId: string;
  endedAt: number | null;
  lostAt: number | null;
  teardownConfirmedAt: number | null;
};

function* publicationWorkSteps(q: Q, runId: string) {
  const { runnerWork: w } = q.t;
  return yield* q.one(
    q.orm
      .select({
        runId: w.runId,
        generation: w.generation,
        commandId: w.commandId,
        endedAt: w.endedAt,
        lostAt: w.lostAt,
        teardownConfirmedAt: w.teardownConfirmedAt,
      })
      .from(w)
      .where(eq(w.runId, runId)),
  );
}

function* publicationHoldsWorkSteps(q: Q, work: PublicationWork, at: number): Steps<boolean> {
  if (work.endedAt === null)
    return yield* awaitLostPublicationSteps(q, work.runId, work.generation, at);
  if (work.lostAt === null) return false;
  const jobKey = `${PUBLICATION_RECOVERY_JOB}:${work.runId}:${work.generation}`;
  if ((yield* jobStatusByKeySteps(q, jobKey)) === null) return false;
  const { workItem: i } = q.t;
  const running = yield* q.one(
    q.orm
      .select({ id: i.id })
      .from(i)
      .where(and(eq(i.currentRunId, work.runId), eq(i.state, "running"))),
  );
  return (
    running !== undefined && (yield* runnerResultForCommandSteps(q, work, work.commandId)) !== null
  );
}

export function* runnerWorkGenerationSteps(q: Q, runId: string): Steps<number | null> {
  const { runnerWork: work } = q.t;
  const row = yield* q.one(
    q.orm.select({ generation: work.generation }).from(work).where(eq(work.runId, runId)),
  );
  return row?.generation ?? null;
}

export function* runnerWorkLivenessSteps(q: Q, runId: string, generation: number) {
  const { runnerWork: work } = q.t;
  return yield* q.one(
    q.orm
      .select({ confirmedAt: work.confirmedAt, lostAt: work.lostAt })
      .from(work)
      .where(and(eq(work.runId, runId), eq(work.generation, generation))),
  );
}

export function* runnerLastSeenSteps(q: Q, runnerId: string): Steps<number | null> {
  const { runner } = q.t;
  const row = yield* q.one(
    q.orm.select({ lastSeen: runner.lastSeenAt }).from(runner).where(eq(runner.id, runnerId)),
  );
  return row?.lastSeen ?? null;
}

export function* runnerWorkUnreachableSteps(
  q: Q,
  runId: string,
  generation: number,
  leaseCutoff: number,
  seenBy: number,
): Steps<boolean> {
  const { runnerWork: w, runner } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(w)
      .innerJoin(runner, eq(runner.id, w.runnerId))
      .where(
        and(
          eq(w.runId, runId),
          eq(w.generation, generation),
          isNull(w.endedAt),
          gt(w.leaseUntil, leaseCutoff),
          lte(sql`COALESCE(${runner.lastSeenAt}, 0)`, seenBy),
        ),
      ),
  );
  return row !== undefined;
}

export function* setRunnerWorkCursorSteps(q: Q, runId: string, generation: number, cursor: number) {
  const { runnerWork: work } = q.t;
  yield* q.exec(
    q.orm
      .update(work)
      .set({ consumedSequence: sql`greatest(${work.consumedSequence}, ${cursor})` })
      .where(and(eq(work.runId, runId), eq(work.generation, generation))),
  );
}

export const PUBLICATION_RECOVERY_JOB = "recover_publication";

export function* scheduleLostPublicationSteps(q: Q, runId: string, generation: number, at: number) {
  const { runnerWork: w } = q.t;
  const work = yield* q.one(
    q.orm
      .select({ commandId: w.commandId })
      .from(w)
      .where(and(eq(w.runId, runId), eq(w.generation, generation), isNull(w.endedAt))),
  );
  const address = { runId, generation, kind: "candidate" as const, sequence: 0 };
  const receipt = work && (yield* runBundleSteps(q, address));
  if (receipt?.status !== "ready" || receipt.commandId !== work?.commandId || !receipt.outcome)
    return false;
  const jobKey = `${PUBLICATION_RECOVERY_JOB}:${runId}:${generation}`;
  const payload = { receiptId: receipt.id };
  yield* enqueueJobOnceSteps(q, { queue: PUBLICATION_RECOVERY_JOB, jobKey, payload, now: at });
  const status = yield* jobStatusByKeySteps(q, jobKey);
  if (status === "pending" || status === "running") return true;
  return (yield* runnerResultForCommandSteps(q, { runId, generation }, work.commandId)) !== null;
}

/**
 * Lost work whose sealed candidate Paws publishes itself stays open, marked lost, with its turn
 * wait, so the recorded result settles the turn and a restarted Paws can re-attach to it. True
 * while that recovery stands; the recovery ends the work when it refuses or skips the push.
 */
export function* awaitLostPublicationSteps(
  q: Q,
  runId: string,
  generation: number,
  at: number,
): Steps<boolean> {
  if (!(yield* scheduleLostPublicationSteps(q, runId, generation, at))) return false;
  const { runnerWork: work, runnerWorkGrant: grant } = q.t;
  yield* q.exec(
    q.orm
      .update(work)
      .set({ lostAt: sql`COALESCE(${work.lostAt}, ${at})` })
      .where(and(eq(work.runId, runId), eq(work.generation, generation))),
  );
  yield* q.exec(q.orm.delete(grant).where(eq(grant.runId, runId)));
  return true;
}

/** Ends lost work and its turn wait unless Paws is publishing its sealed candidate instead. */
export function* endLostRunnerWorkSteps(
  q: Q,
  runId: string,
  generation: number,
  at: number,
  recover = true,
): Steps<boolean> {
  if (recover && (yield* awaitLostPublicationSteps(q, runId, generation, at))) return true;
  const { runnerWork: work, runnerWorkGrant: grant } = q.t;
  yield* q.exec(
    q.orm
      .update(work)
      .set({ endedAt: at, lostAt: sql`COALESCE(${work.lostAt}, ${at})` })
      .where(and(eq(work.runId, runId), eq(work.generation, generation), isNull(work.endedAt))),
  );
  yield* closeRunnerTurnWaitSteps(q, runId, generation, "cancelled", "Runner work was lost", at);
  yield* q.exec(q.orm.delete(grant).where(eq(grant.runId, runId)));
  return false;
}

export function* runWaitsOnQuestionSteps(q: Q, runId: string): Steps<boolean> {
  const { question } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ status: question.status, cancelledAt: question.cancelledAt })
      .from(question)
      .where(eq(question.runId, runId)),
  );
  return (
    rows.length === 0 ||
    rows.some(
      (row) => (row.status === "open" || row.status === "queued") && row.cancelledAt === null,
    )
  );
}

export function* lastRunResultSteps(q: Q, itemId: string) {
  const { runnerResult: result, runnerCommand: command, run } = q.t;
  return yield* q.one(
    q.orm
      .select({
        runnerId: command.runnerId,
        runId: result.runId,
        envelope: jsonText(command.envelope),
        payload: jsonText(result.payload),
      })
      .from(result)
      .innerJoin(command, eq(command.id, result.commandId))
      .innerJoin(run, eq(run.id, result.runId))
      .where(and(eq(run.itemId, itemId), eq(command.kind, "run")))
      .orderBy(sql`${result.receivedAt} DESC`, sql`${result.generation} DESC`)
      .limit(1),
  );
}

export function* usageLimitResetSteps(
  q: Q,
  agent: string,
  sessionId: string | null,
  now: number,
): Steps<number | null> {
  if (sessionId === null) return null;
  const { runner, runnerAgentPolicy: policy, agentAccountHealth: health } = q.t;
  const { workspace, linearSession: session } = q.t;
  const sessionWorkspaces = q.orm
    .select({ id: workspace.id })
    .from(workspace)
    .innerJoin(session, eq(session.organizationId, workspace.linearOrganizationId))
    .where(eq(session.sessionId, sessionId));
  const inScope = and(
    eq(runner.status, "active"),
    isNull(runner.revokedAt),
    inArray(runner.workspaceId, sessionWorkspaces),
  );
  const cooldowns = yield* q.all(
    q.orm
      .select({ at: policy.cooldownUntil })
      .from(policy)
      .innerJoin(runner, eq(runner.id, policy.runnerId))
      .where(and(eq(policy.agent, agent), gt(policy.cooldownUntil, now), inScope)),
  );
  const checks = yield* q.all(
    q.orm
      .select({ at: health.nextCheckAt })
      .from(health)
      .innerJoin(runner, eq(runner.id, health.runnerId))
      .where(
        and(
          eq(health.agent, agent),
          inArray(health.state, ["exhausted", "restricted"]),
          ne(health.scope, "binding"),
          gt(health.nextCheckAt, now),
          inScope,
        ),
      ),
  );
  const times = [...cooldowns, ...checks]
    .map((row) => row.at)
    .filter((at): at is number => at !== null);
  return times.length ? Math.min(...times) : null;
}
