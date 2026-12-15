import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q, type Steps } from "./db";
import { ownerGoneSteps } from "./instances";
import { getJobSteps, parkLeasedJobSteps, type Job } from "./jobs";
import { jsonField } from "./json-text";

export type RunnerTurnWait = {
  jobId: number;
  runId: string;
  commandId: string;
  generation: number;

  deadline: number;

  wakeAt: number;

  consumedSequence: number;

  resultReady: boolean;
};

type NewRunnerTurnWait = {
  runId: string;
  commandId: string;
  generation: number;
  deadline: number;
  wakeAt: number;
  now: number;
};

export const PUBLICATION_RECOVERY_JOB = "recover_publication";

export const publicationRecoveryJobKey = (runId: string, generation: number) =>
  `${PUBLICATION_RECOVERY_JOB}:${runId}:${generation}`;

export function publicationRecoveringSql(q: Q) {
  const { runnerWork: w } = q.t;
  return sql`(${w.lostAt} IS NOT NULL AND EXISTS (SELECT 1 FROM job tw
    WHERE tw.job_key = ${JOB_KIND.runnerTurn} || ':' || ${w.runId} || ':' || ${w.generation}
    AND tw.status IN ('pending', 'running')) AND EXISTS (SELECT 1 FROM job pr
    WHERE pr.job_key = ${PUBLICATION_RECOVERY_JOB} || ':' || ${w.runId} || ':' || ${w.generation}
    AND (pr.status IN ('pending', 'running') OR (pr.status = 'done' AND EXISTS (SELECT 1
      FROM runner_result rr WHERE rr.run_id = ${w.runId} AND rr.generation = ${w.generation}
      AND rr.command_id = ${w.commandId})))))`;
}

export function runnerTurnWaitKey(runId: string, generation: number): string {
  return `${JOB_KIND.runnerTurn}:${runId}:${generation}`;
}

function openWaits(q: Q, runId: string) {
  const { job } = q.t;
  return and(
    eq(job.queue, JOB_KIND.runnerTurn),
    inArray(job.status, ["pending", "running"]),
    eq(jsonField(job.payload, "runId"), runId),
  );
}

/** Parks the wait for a dispatched command; a key already used by this run and generation is reopened for it. */
export function* parkRunnerTurnWaitSteps(q: Q, wait: NewRunnerTurnWait): Steps<number> {
  const { job } = q.t;
  yield* closeWaitsSteps(
    q,
    and(
      openWaits(q, wait.runId),
      lt(sql`(${jsonField(job.payload, "generation")})::bigint`, wait.generation),
    ),
    "cancelled",
    "Superseded by a newer generation",
    wait.now,
  );
  const payload = {
    runId: wait.runId,
    commandId: wait.commandId,
    generation: wait.generation,
    deadline: wait.deadline,
  };
  const row = yield* q.one(
    q.orm
      .insert(job)
      .values({
        queue: JOB_KIND.runnerTurn,
        jobKey: runnerTurnWaitKey(wait.runId, wait.generation),
        payload,
        priority: 5,
        runAt: wait.wakeAt,
        maxAttempts: 10,
        createdAt: wait.now,
      })
      .onConflictDoUpdate({
        target: job.jobKey,
        set: {
          payload,
          status: "pending",
          runAt: wait.wakeAt,
          attempts: 0,
          lockedBy: null,
          lockedUntil: null,
          lastError: null,
          finishedAt: null,
        },
        setWhere: eq(job.queue, JOB_KIND.runnerTurn),
      })
      .returning({ id: job.id }),
  );
  if (!row) throw new Error("Runner turn wait was not stored");
  return row.id;
}

export function* closeRunnerTurnWaitSteps(
  q: Q,
  runId: string,
  generation: number,
  status: "done" | "cancelled",
  reason: string | null,
  now: number,
): Steps<number> {
  const { job } = q.t;
  return yield* closeWaitsSteps(
    q,
    and(openWaits(q, runId), eq(job.jobKey, runnerTurnWaitKey(runId, generation))),
    status,
    reason,
    now,
  );
}

/** Closes every open wait of a run that ended or was lost, whatever its generation. */
export function* closeRunnerTurnWaitsForRunSteps(
  q: Q,
  runId: string,
  reason: string,
  now: number,
): Steps<number> {
  return yield* closeWaitsSteps(q, openWaits(q, runId), "cancelled", reason, now);
}

function* closeWaitsSteps(
  q: Q,
  where: ReturnType<typeof openWaits>,
  status: "done" | "cancelled",
  reason: string | null,
  now: number,
): Steps<number> {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({ status, lastError: reason, lockedBy: null, lockedUntil: null, finishedAt: now })
      .where(where)
      .returning({ id: job.id }),
  );
  return rows.length;
}

export function* wakeRunnerTurnWaitSteps(
  q: Q,
  key: { runId: string; generation: number; commandId: string },
  at: number,
): Steps<boolean> {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({
        runAt: sql`CASE WHEN ${job.status} = 'running' THEN GREATEST(${job.runAt} + 1, ${at})
          ELSE LEAST(${job.runAt}, ${at}) END`,
      })
      .where(
        and(
          openWaits(q, key.runId),
          eq(job.jobKey, runnerTurnWaitKey(key.runId, key.generation)),
          eq(jsonField(job.payload, "commandId"), key.commandId),
        ),
      )
      .returning({ status: job.status }),
  );
  return rows.some((row) => row.status === "pending");
}

export function* runnerTurnWaitSteps(q: Q, runId: string): Steps<RunnerTurnWait | null> {
  const { job, runnerWork: w, runnerResult: r } = q.t;
  const generation = sql<number>`(${jsonField(job.payload, "generation")})::bigint`;
  const row = yield* q.one(
    q.orm
      .select({
        jobId: job.id,
        runId: w.runId,
        commandId: w.commandId,
        generation: w.generation,
        deadline: sql<number>`(${jsonField(job.payload, "deadline")})::bigint`.mapWith(Number),
        wakeAt: job.runAt,
        consumedSequence: w.consumedSequence,
        resultReady: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${r} WHERE ${r.runId}=${w.runId}
          AND ${r.generation}=${w.generation} AND ${r.commandId}=${w.commandId}) THEN 1 ELSE 0 END`.mapWith(
          Number,
        ),
      })
      .from(job)
      .innerJoin(
        w,
        and(
          eq(w.runId, runId),
          eq(sql`${generation}`, w.generation),
          eq(jsonField(job.payload, "commandId"), w.commandId),
        ),
      )
      .where(and(openWaits(q, runId), or(isNull(w.endedAt), publicationRecoveringSql(q)))),
  );
  return row ? { ...row, resultReady: row.resultReady === 1 } : null;
}

export function* dueRunnerTurnWaitSteps(
  q: Q,
  job: Job,
  self: string | undefined,
  now: number,
): Steps<{ wait: RunnerTurnWait; owner: string | null; ownerGone: boolean } | null> {
  const { runId } = (job.payload ?? {}) as { runId?: unknown };
  if (typeof runId !== "string") return null;
  const wait = yield* runnerTurnWaitSteps(q, runId);
  if (wait?.jobId !== job.id) return null;
  const { run } = q.t;
  const row = yield* q.one(
    q.orm.select({ owner: run.ownerInstance }).from(run).where(eq(run.id, runId)),
  );
  const owner = row?.owner ?? null;
  const ownerGone = owner !== null && (yield* ownerGoneSteps(q, self, now))(owner);
  return { wait, owner, ownerGone };
}

/** The claim on `job` is unexpired and it is still the wait for its run's open command. */
export function* runnerTurnWaitClaimedSteps(q: Q, job: Job, now: number): Steps<boolean> {
  const { runId } = (job.payload ?? {}) as { runId?: unknown };
  if (typeof runId !== "string") return false;
  const current = yield* getJobSteps(q, job.id);
  if (
    current?.status !== "running" ||
    current.lockedBy !== job.lockedBy ||
    current.activationId !== job.activationId ||
    (current.lockedUntil ?? 0) <= now
  )
    return false;
  return (yield* runnerTurnWaitSteps(q, runId))?.jobId === job.id;
}

/**
 * Holds a claimed wait whose command is still outstanding: it parks again `recheckMs` later, so it
 * stays parked rather than due. Returns false for a wait that no longer matches the run's open
 * command; the job loop then completes it.
 */
export function* holdRunnerTurnWaitSteps(
  q: Q,
  job: Job,
  now: number,
  recheckMs: number,
): Steps<boolean> {
  const { runId } = (job.payload ?? {}) as { runId?: unknown };
  if (typeof runId !== "string") return false;
  const wait = yield* runnerTurnWaitSteps(q, runId);
  if (wait?.jobId !== job.id) return false;
  return yield* parkLeasedJobSteps(q, job, {
    runAt: now + recheckMs,
    payload: job.payload,
    attempts: 0,
    now,
  });
}
