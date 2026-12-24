import { itemKeySql } from "./item-key";
import { and, eq, gt, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { type WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import { type ItemHoldReason } from "./item-hold";
import { itemPhaseObservationsSteps, type ItemPhaseObservation } from "./item-phase-observations";
import { jsonField } from "./json-text";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { runnerLeaseCutoff } from "./runner-lease";
import { type RunnerSetupHold } from "./runner-setup-hold";
import { workspacePayerSteps } from "./work-payer";
import { usagePausesSteps } from "./usage-pause";

export type ItemPhaseItem = {
  id: string;
  identifier: string;
  state: WorkItemState;
  version: number;
  currentRunId: string | null;
  createdAt: number;
  stateSince: number | null;
  workspaceId: string | null;
};

export type ItemPhaseHold = {
  reason: ItemHoldReason;
  blockers: string[];
  since: number | null;
};

export type ItemPhaseSources = {
  items: ItemPhaseItem[];
  live: Set<string>;
  setupHolds: Map<
    string,
    {
      reason: RunnerSetupHold["reason"];
      runnerName: string | null;
      since: number;
      /** The agent whose workspace key failed, which only an admin can fix. */
      workspaceKeyAgent: string | null;
    }
  >;
  holds: Map<string, ItemPhaseHold>;
  positions: Map<string, number>;
  observations: ItemPhaseObservation[];
  work: Map<
    string,
    { runnerName: string; live: boolean; acknowledgedAt: number | null; waitSince: number | null }
  >;
  pauses: Map<string, { resumeAt: number; pausedAt: number }>;
};

export function* itemPhaseSourcesSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<ItemPhaseSources> {
  const { workItem: i, workItemEvent: e, linearSession: s, workspace: w } = q.t;
  const { agentWait, runnerCommand } = q.t;
  const { job, runnerWork, runner, runnerSetupHold, itemHold, itemHoldInterval, queuePosition } =
    q.t;
  const ids = [...itemIds];
  const items = (yield* q.all(
    q.orm
      .select({
        id: i.id,
        identifier: itemKeySql(i),
        state: i.state,
        version: i.version,
        currentRunId: i.currentRunId,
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
  const work = yield* q.all(
    q.orm
      .select({
        itemId: i.id,
        runnerName: runner.name,
        leaseUntil: runnerWork.leaseUntil,
        acknowledgedAt: runnerCommand.acknowledgedAt,
        waitSince: agentWait.startedAt,
      })
      .from(runnerWork)
      .innerJoin(i, eq(i.currentRunId, runnerWork.runId))
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .leftJoin(runnerCommand, eq(runnerCommand.id, runnerWork.commandId))
      .leftJoin(
        agentWait,
        and(eq(agentWait.runId, runnerWork.runId), eq(agentWait.generation, runnerWork.generation)),
      )
      .where(and(inArray(i.id, ids), isNull(runnerWork.endedAt))),
  );
  const leases = work.filter((row) => row.leaseUntil > runnerLeaseCutoff(now));
  const pauses = yield* usagePausesSteps(
    q,
    items.flatMap((item) => (item.currentRunId ? [item.currentRunId] : [])),
  );
  const setupHolds = yield* q.all(
    q.orm
      .select({
        itemId: runnerSetupHold.itemId,
        reason: sql<RunnerSetupHold["reason"]>`${runnerSetupHold.reason}`,
        runnerName: runner.name,
        since: runnerSetupHold.since,
        agent: runnerSetupHold.agent,
        paidBy: i.paidBy,
      })
      .from(runnerSetupHold)
      .innerJoin(i, eq(i.id, runnerSetupHold.itemId))
      .leftJoin(runner, eq(runner.id, runnerSetupHold.runnerId))
      .where(inArray(runnerSetupHold.itemId, ids)),
  );
  const keyAgents = new Map<string, string | null>();
  for (const { itemId, reason, agent, paidBy } of setupHolds) {
    if (reason !== "sign-in-expired") continue;
    const workspaceId = paidBy ? null : (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
    const payer = paidBy ?? (workspaceId ? yield* workspacePayerSteps(q, workspaceId) : "member");
    if (payer === "workspace") keyAgents.set(itemId, agent);
  }
  const holds = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        reason: itemHold.reason,
        blockers: itemHold.blockers,
        since: itemHoldInterval.startedAt,
      })
      .from(itemHold)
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
    setupHolds: new Map(
      setupHolds.map(({ itemId, reason, runnerName, since }) => [
        itemId,
        { reason, runnerName, since, workspaceKeyAgent: keyAgents.get(itemId) ?? null },
      ]),
    ),
    holds: new Map(
      holds.map(({ itemId, ...hold }) => [
        itemId,
        { ...hold, reason: hold.reason as ItemHoldReason, blockers: hold.blockers as string[] },
      ]),
    ),
    positions: new Map(positions.map((row) => [row.itemId, row.position])),
    observations: yield* itemPhaseObservationsSteps(q, ids),
    work: new Map(
      work.map(({ itemId, leaseUntil, ...row }) => [
        itemId,
        { ...row, live: leaseUntil > runnerLeaseCutoff(now) },
      ]),
    ),
    pauses,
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
