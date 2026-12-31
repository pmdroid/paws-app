import { and, eq, gt, inArray } from "drizzle-orm";
import { systemClock } from "../core";
import { resumeAccountHealthNowSteps } from "./agent-account-health";
import { type Db, type Q, type Steps } from "./db";
import {
  accrueAwakeSteps,
  getWorkItemSteps,
  excludeCloseoutWaitSteps,
  type WorkItemRecord,
} from "./items";
import { emitJobReady } from "./jobs";
import { wakePausedTurnsSteps } from "./paused-turns";
import { clearWaitSteps, recordWaitSteps } from "./wait-record";
import { itemWorkRunSteps } from "./turn-executions";
import { usagePause as usagePauseTable } from "./schema-pg";

export type UsagePause = typeof usagePauseTable.$inferSelect;

export function* clearUsageWaitSteps(q: Q, item: WorkItemRecord, now: number) {
  const [row] = yield* clearWaitSteps(q, item.id, "usage_pause", now);
  if (row && row.detail.runId === (yield* itemWorkRunSteps(q, item)))
    yield* excludeCloseoutWaitSteps(q, item, row.since, Math.min(now, row.deadlineAt ?? now));
}

export async function startUsagePause(
  store: Db,
  pause: UsagePause,
  mono = systemClock.mono(),
): Promise<void> {
  await store.transaction((q) => startUsagePauseSteps(q, pause, mono));
}

export function* startUsagePauseSteps(
  q: Q,
  pause: UsagePause,
  mono = systemClock.mono(),
): Steps<void> {
  const usagePauseTable = q.t.usagePause;
  const {
    outcome: { item },
  } = yield* accrueAwakeSteps(q, pause.itemId, mono, pause.pausedAt);
  const works = yield* itemWorkRunSteps(q, item);
  if (works !== null && works !== pause.runId) return;
  yield* q.exec(
    q.orm
      .insert(usagePauseTable)
      .values({
        runId: pause.runId,
        itemId: pause.itemId,
        agent: pause.agent,
        runnerId: pause.runnerId,
        resetsAt: pause.resetsAt,
        resumeAt: pause.resumeAt,
        pausedAt: pause.pausedAt,
      })
      .onConflictDoUpdate({
        target: usagePauseTable.runId,
        set: {
          agent: pause.agent,
          runnerId: pause.runnerId,
          resetsAt: pause.resetsAt,
          resumeAt: pause.resumeAt,
          pausedAt: pause.pausedAt,
        },
      }),
  );
  if (
    works !== pause.runId ||
    item.cancelRequested ||
    !["running", "recovering", "verifying", "merge_queue"].includes(item.state)
  )
    return;
  yield* clearUsageWaitSteps(q, item, pause.pausedAt);
  yield* recordWaitSteps(
    q,
    {
      itemId: item.id,
      reason: "usage_pause",
      detail: { runId: pause.runId },
      deadlineAt: pause.resumeAt,
      lookAt: pause.resumeAt,
    },
    pause.pausedAt,
  );
}

export function* usagePauseSteps(q: Q, runId: string): Steps<UsagePause | null> {
  return (yield* usagePausesSteps(q, [runId])).get(runId) ?? null;
}

export function* usagePausesSteps(q: Q, runIds: readonly string[]): Steps<Map<string, UsagePause>> {
  const pauses = q.t.usagePause;
  const rows = yield* q.all(
    q.orm
      .select({
        runId: pauses.runId,
        itemId: pauses.itemId,
        agent: pauses.agent,
        runnerId: pauses.runnerId,
        resetsAt: pauses.resetsAt,
        resumeAt: pauses.resumeAt,
        pausedAt: pauses.pausedAt,
      })
      .from(pauses)
      .where(inArray(pauses.runId, [...runIds])),
  );
  return new Map(rows.map((row) => [row.runId, row]));
}

export async function usagePause(store: Db, runId: string): Promise<UsagePause | null> {
  return store.run((q) => usagePauseSteps(q, runId));
}

export async function endUsagePause(
  store: Db,
  runId: string,
  mono = systemClock.mono(),
  now = systemClock.now(),
): Promise<void> {
  await store.transaction((q) => endUsagePauseSteps(q, runId, mono, now));
}

export function* endUsagePauseSteps(
  q: Q,
  runId: string,
  mono = systemClock.mono(),
  now = systemClock.now(),
): Steps<void> {
  const pause = yield* usagePauseSteps(q, runId);
  if (!pause) return;
  const {
    outcome: { item },
  } = yield* accrueAwakeSteps(q, pause.itemId, mono, now);
  if ((yield* itemWorkRunSteps(q, item)) === runId) yield* clearUsageWaitSteps(q, item, now);
  yield* q.exec(q.orm.delete(q.t.usagePause).where(eq(q.t.usagePause.runId, runId)));
}

/* Invariant: A run that is over waits for nothing. */
export function* dropUsagePauseSteps(q: Q, runId: string, now: number): Steps<void> {
  const pause = yield* usagePauseSteps(q, runId);
  if (!pause) return;
  const item = yield* getWorkItemSteps(q, pause.itemId, true);
  if (item && (yield* itemWorkRunSteps(q, item)) === runId)
    yield* clearUsageWaitSteps(q, item, now);
  yield* q.exec(q.orm.delete(q.t.usagePause).where(eq(q.t.usagePause.runId, runId)));
}

export function* resumeUsagePauseNowSteps(q: Q, runId: string, now: number): Steps<boolean> {
  const { usagePause: pauses, runnerAgentPolicy } = q.t;
  const pause = yield* usagePauseSteps(q, runId);
  if (!pause) return false;
  const item = yield* getWorkItemSteps(q, pause.itemId, true);
  if (!item || (yield* itemWorkRunSteps(q, item)) !== runId) return false;
  yield* clearUsageWaitSteps(q, item, now);
  yield* q.exec(q.orm.update(pauses).set({ resumeAt: now }).where(eq(pauses.runId, runId)));
  yield* q.exec(
    q.orm
      .update(runnerAgentPolicy)
      .set({ cooldownUntil: 0 })
      .where(
        and(
          eq(runnerAgentPolicy.agent, pause.agent),
          gt(runnerAgentPolicy.cooldownUntil, 0),
          pause.runnerId === null ? undefined : eq(runnerAgentPolicy.runnerId, pause.runnerId),
        ),
      ),
  );
  yield* resumeAccountHealthNowSteps(q, pause.agent, pause.runnerId, now);
  yield* wakePausedTurnsSteps(q, now, item.id);
  return true;
}

// Why: Resume now: end the wait and lift the agent's cooldown so placement can try it again.
export async function resumeUsagePauseNow(store: Db, runId: string, now: number): Promise<boolean> {
  const resumed = await store.transaction((q) => resumeUsagePauseNowSteps(q, runId, now));
  if (resumed) emitJobReady(store);
  return resumed;
}
