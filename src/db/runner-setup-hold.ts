import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { JOB_KIND, type RunnerSetupNeed } from "../core";
import { emitJobReady, enqueueJobSteps } from "./jobs";
import { type Q, type Steps, type Db } from "./db";

export type RunnerSetupHold = {
  itemId: string;
  ownerUserId: string | null;
  reason: RunnerSetupNeed["reason"];
  runnerId: string | null;
  agent: string | null;
  provider: string | null;
  workspacePays: boolean;
  runId: string | null;
  since: number;
  notifiedAt: number | null;
};

function holdColumns(q: Q) {
  const { runnerSetupHold } = q.t;
  return {
    itemId: runnerSetupHold.itemId,
    ownerUserId: runnerSetupHold.ownerUserId,
    reason: sql<RunnerSetupHold["reason"]>`${runnerSetupHold.reason}`,
    runnerId: runnerSetupHold.runnerId,
    agent: runnerSetupHold.agent,
    provider: runnerSetupHold.provider,
    workspacePays: runnerSetupHold.workspacePays,
    runId: runnerSetupHold.runId,
    since: runnerSetupHold.since,
    notifiedAt: runnerSetupHold.notifiedAt,
  };
}

export function* getRunnerSetupHoldSteps(q: Q, itemId: string): Steps<RunnerSetupHold | null> {
  const { runnerSetupHold } = q.t;
  const row = yield* q.one(
    q.orm.select(holdColumns(q)).from(runnerSetupHold).where(eq(runnerSetupHold.itemId, itemId)),
  );
  return row ?? null;
}

export async function getRunnerSetupHold(
  store: Db,
  itemId: string,
): Promise<RunnerSetupHold | null> {
  return store.run((q) => getRunnerSetupHoldSteps(q, itemId));
}

export function* listRunnerSetupHoldsSteps(q: Q, ownerUserId?: string): Steps<RunnerSetupHold[]> {
  const { runnerSetupHold } = q.t;
  return yield* q.all(
    q.orm
      .select(holdColumns(q))
      .from(runnerSetupHold)
      .where(ownerUserId === undefined ? undefined : eq(runnerSetupHold.ownerUserId, ownerUserId))
      .orderBy(asc(runnerSetupHold.since), asc(runnerSetupHold.itemId)),
  );
}

type HoldInput = {
  itemId: string;
  ownerUserId: string | null;
  reason: RunnerSetupHold["reason"];
  runnerId?: string | null;
  agent?: string | null;
  provider?: string | null;
  workspacePays?: boolean;
  runId?: string | null;
  now: number;
};

export function* holdForRunnerSetupSteps(q: Q, input: HoldInput): Steps<RunnerSetupHold> {
  const { runnerSetupHold } = q.t;
  const hold = {
    ownerUserId: input.ownerUserId,
    reason: input.reason,
    runnerId: input.runnerId ?? null,
    agent: input.agent ?? null,
    provider: input.provider ?? null,
    workspacePays: input.workspacePays ?? false,
  };
  yield* q.exec(
    q.orm
      .insert(runnerSetupHold)
      .values({ itemId: input.itemId, ...hold, runId: input.runId ?? null, since: input.now })
      .onConflictDoUpdate({
        target: runnerSetupHold.itemId,
        set: {
          ...hold,
          runId: sql`COALESCE(excluded.run_id,${runnerSetupHold.runId})`,
          // Why: A person has to hear when the work waits for something else than they were told.
          notifiedAt: sql`CASE WHEN (${runnerSetupHold.reason}, ${runnerSetupHold.runnerId}, ${runnerSetupHold.agent}, ${runnerSetupHold.provider}, ${runnerSetupHold.workspacePays}) IS NOT DISTINCT FROM (excluded.reason, excluded.runner_id, excluded.agent, excluded.provider, excluded.workspace_pays) THEN ${runnerSetupHold.notifiedAt} END`,
        },
      }),
  );
  return (yield* getRunnerSetupHoldSteps(q, input.itemId))!;
}

export async function holdForRunnerSetup(store: Db, input: HoldInput): Promise<RunnerSetupHold> {
  return store.run((q) => holdForRunnerSetupSteps(q, input));
}

export function* markRunnerSetupNotifiedSteps(q: Q, itemId: string, now: number): Steps<void> {
  const { runnerSetupHold } = q.t;
  yield* q.exec(
    q.orm
      .update(runnerSetupHold)
      .set({ notifiedAt: now })
      .where(and(eq(runnerSetupHold.itemId, itemId), isNull(runnerSetupHold.notifiedAt))),
  );
}

/* Why: End a hold, for the resume that starts the item again. A hold that stopped a run leaves
 * that run for `takeRunnerSetupResumeSteps`. False when the hold was already gone, so two checks
 * at once resume the item once. Call inside the transaction that posts the resume.
 */
export function* releaseRunnerSetupHoldSteps(q: Q, itemId: string, now?: number): Steps<boolean> {
  const { runnerSetupHold, runnerSetupResume } = q.t;
  const hold = yield* getRunnerSetupHoldSteps(q, itemId);
  if (!hold) return false;
  const deleted = yield* q.all(
    q.orm
      .delete(runnerSetupHold)
      .where(eq(runnerSetupHold.itemId, itemId))
      .returning({ itemId: runnerSetupHold.itemId }),
  );
  if (deleted.length === 0) return false;
  if (hold.runId !== null && now !== undefined)
    yield* q.exec(
      q.orm
        .insert(runnerSetupResume)
        .values({ itemId, runId: hold.runId, releasedAt: now })
        .onConflictDoUpdate({
          target: runnerSetupResume.itemId,
          set: { runId: hold.runId, releasedAt: now },
        }),
    );
  return true;
}

// Why: The run that a hold stopped goes on once the hold ends, so its agents and providers still count.
export function* runnerSetupKeepsRunSteps(q: Q, itemId: string, runId: string): Steps<boolean> {
  const { runnerSetupResume } = q.t;
  if ((yield* getRunnerSetupHoldSteps(q, itemId))?.runId === runId) return true;
  const row = yield* q.one(
    q.orm
      .select({ runId: runnerSetupResume.runId })
      .from(runnerSetupResume)
      .where(eq(runnerSetupResume.itemId, itemId)),
  );
  return row?.runId === runId;
}

export function* takeRunnerSetupResumeSteps(q: Q, itemId: string, runId: string): Steps<boolean> {
  const { runnerSetupResume } = q.t;
  const row = yield* q.one(
    q.orm
      .delete(runnerSetupResume)
      .where(eq(runnerSetupResume.itemId, itemId))
      .returning({ runId: runnerSetupResume.runId }),
  );
  return row?.runId === runId;
}

export function* enqueueRunnerSetupCheckSteps(
  q: Q,
  ownerUserId: string,
  now: number,
): Steps<boolean> {
  const { job } = q.t;
  const owner = sql`(${job.payload}->>'ownerUserId')`;
  const pending = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.runnerSetupCheck),
          eq(job.status, "pending"),
          sql`${owner} = ${ownerUserId}`,
        ),
      )
      .limit(1),
  );
  if (pending) return false;
  yield* enqueueJobSteps(q, {
    queue: JOB_KIND.runnerSetupCheck,
    payload: { ownerUserId },
    maxAttempts: 3,
    now,
  });
  return true;
}

export async function enqueueRunnerSetupCheck(
  store: Db,
  ownerUserId: string,
  now: number,
): Promise<void> {
  if (await store.run((q) => enqueueRunnerSetupCheckSteps(q, ownerUserId, now)))
    emitJobReady(store);
}

export function* enqueueRunnerSetupChecksSteps(
  q: Q,
  now: number,
  serves?: { runnerId: string | null; ownerUserId?: string | null },
): Steps<boolean> {
  const { runnerSetupHold: h, runner } = q.t;
  let owners: string[] | undefined;
  if (serves) {
    const id = serves.runnerId ?? "";
    const own = yield* q.one(
      q.orm
        .select({ owner: runner.ownerUserId, isolation: runner.isolation })
        .from(runner)
        .where(eq(runner.id, id)),
    );
    if (own?.isolation !== "issue_vm")
      owners = [own?.owner, serves.ownerUserId].filter(
        (owner): owner is string => typeof owner === "string",
      );
    if (owners?.length === 0) return false;
  }
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ id: h.ownerUserId })
      .from(h)
      .where(
        and(
          isNotNull(h.ownerUserId),
          owners === undefined ? undefined : inArray(h.ownerUserId, owners),
        ),
      ),
  );
  let queued = false;
  for (const row of rows)
    if (row.id !== null && (yield* enqueueRunnerSetupCheckSteps(q, row.id, now))) queued = true;
  return queued;
}

export async function enqueueRunnerSetupChecks(store: Db, now: number): Promise<void> {
  if (await store.transaction((q) => enqueueRunnerSetupChecksSteps(q, now))) emitJobReady(store);
}
