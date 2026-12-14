import { and, eq, gt, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { type WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import { type ItemHoldReason } from "./item-hold";
import { itemPhaseObservationsSteps, type ItemPhaseObservation } from "./item-phase-observations";
import { jsonField } from "./json-text";
import { runnerLeaseCutoff } from "./runner-lease";
import { type RunnerSetupHold } from "./runner-setup-hold";

export type ItemPhaseItem = {
  id: string;
  identifier: string;
  state: WorkItemState;
  version: number;
  createdAt: number;
  stateSince: number | null;
  workspaceId: string | null;
};

export type ItemPhaseHold = {
  reason: ItemHoldReason;
  blockers: string[];
  pinnedRunnerId: string | null;
  pinnedRunnerName: string | null;
  pinnedSince: number | null;
  since: number | null;
};

export type ItemPhaseSources = {
  items: ItemPhaseItem[];
  live: Set<string>;
  setupHolds: Map<
    string,
    { reason: RunnerSetupHold["reason"]; runnerName: string | null; since: number }
  >;
  holds: Map<string, ItemPhaseHold>;
  positions: Map<string, number>;
  observations: ItemPhaseObservation[];
};

export function* itemPhaseSourcesSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<ItemPhaseSources> {
  const { workItem: i, workItemEvent: e, linearSession: s, workspace: w } = q.t;
  const { job, runnerWork, runner, runnerSetupHold, itemHold, itemHoldInterval, queuePosition } =
    q.t;
  const ids = [...itemIds];
  const items = (yield* q.all(
    q.orm
      .select({
        id: i.id,
        identifier: i.linearIdentifier,
        state: i.state,
        version: i.version,
        createdAt: i.createdAt,
        stateSince: sql<number | null>`(SELECT max(${e.at}) FROM ${e}
          WHERE ${e.itemId} = ${i.id} AND ${e.toState} = ${i.state} AND ${e.fromState} <> ${e.toState})`.mapWith(
          (value) => (value === null ? null : Number(value)),
        ),
        workspaceId: w.id,
      })
      .from(i)
      .leftJoin(s, eq(s.sessionId, i.sessionKey))
      .leftJoin(w, eq(w.linearOrganizationId, s.organizationId))
      .where(inArray(i.id, ids)),
  )) as ItemPhaseItem[];
  const jobs = yield* q.all(
    q.orm
      .select({ itemId: jsonField(job.payload, "itemId") })
      .from(job)
      .where(
        and(
          inArray(jsonField(job.payload, "itemId"), ids),
          eq(job.status, "running"),
          or(isNull(job.lockedUntil), gt(job.lockedUntil, now)),
          or(
            inArray(job.queue, ["item.start", "run.resume", "run.reverify", "github.merge"]),
            like(job.queue, "github.merge.%"),
          ),
        ),
      ),
  );
  const leases = yield* q.all(
    q.orm
      .select({ itemId: i.id })
      .from(runnerWork)
      .innerJoin(i, eq(i.currentRunId, runnerWork.runId))
      .where(
        and(
          inArray(i.id, ids),
          isNull(runnerWork.endedAt),
          gt(runnerWork.leaseUntil, runnerLeaseCutoff(now)),
        ),
      ),
  );
  const setupHolds = yield* q.all(
    q.orm
      .select({
        itemId: runnerSetupHold.itemId,
        reason: sql<RunnerSetupHold["reason"]>`${runnerSetupHold.reason}`,
        runnerName: runner.name,
        since: runnerSetupHold.since,
      })
      .from(runnerSetupHold)
      .leftJoin(runner, eq(runner.id, runnerSetupHold.runnerId))
      .where(inArray(runnerSetupHold.itemId, ids)),
  );
  const holds = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        reason: itemHold.reason,
        blockers: itemHold.blockers,
        pinnedRunnerId: itemHold.pinnedRunnerId,
        pinnedRunnerName: runner.name,
        pinnedSince: itemHold.pinnedSince,
        since: itemHoldInterval.startedAt,
      })
      .from(itemHold)
      .leftJoin(runner, eq(runner.id, itemHold.pinnedRunnerId))
      .leftJoin(
        itemHoldInterval,
        and(eq(itemHoldInterval.itemId, itemHold.itemId), isNull(itemHoldInterval.endedAt)),
      )
      .where(and(inArray(itemHold.itemId, ids), isNotNull(itemHold.reason))),
  );
  const positions = yield* q.all(
    q.orm
      .select({ itemId: queuePosition.itemId, position: queuePosition.position })
      .from(queuePosition)
      .where(inArray(queuePosition.itemId, ids)),
  );
  return {
    items,
    live: new Set([...jobs, ...leases].flatMap((row) => (row.itemId ? [row.itemId] : []))),
    setupHolds: new Map(setupHolds.map(({ itemId, ...hold }) => [itemId, hold])),
    holds: new Map(
      holds.map(({ itemId, ...hold }) => [
        itemId,
        { ...hold, reason: hold.reason as ItemHoldReason, blockers: hold.blockers as string[] },
      ]),
    ),
    positions: new Map(positions.map((row) => [row.itemId, row.position])),
    observations: yield* itemPhaseObservationsSteps(q, ids),
  };
}

export function* itemWorkspaceIdsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, string | null>> {
  if (itemIds.length === 0) return new Map();
  const { workItem: i, linearSession: s, workspace: w } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: i.id, workspaceId: w.id })
      .from(i)
      .leftJoin(s, eq(s.sessionId, i.sessionKey))
      .leftJoin(w, eq(w.linearOrganizationId, s.organizationId))
      .where(inArray(i.id, [...itemIds])),
  );
  return new Map(rows.map((row) => [row.id, row.workspaceId]));
}
