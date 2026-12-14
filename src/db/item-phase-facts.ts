import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { itemActivityFactsForItemsSteps, type ItemActivityFacts } from "./item-activity";
import {
  itemPhaseObservationsForItemsSteps,
  type ItemPhaseObservation,
} from "./item-phase-observations";
import { runnerLeaseCutoff } from "./runner-lease";

export type ItemPhaseFacts = {
  item: {
    id: string;
    state: string;
    version: number;
    createdAt: number;
    currentRunId: string | null;
    workspaceId: string | null;
  };
  entry: { at: number; event: string; reason: string | null } | null;
  hold: {
    reason: string | null;
    blockers: string[];
    pinnedRunnerId: string | null;
    pinnedSince: number | null;
    overlapSince: number | null;
    since: number | null;
  } | null;
  queuePosition: number | null;
  setupHold: {
    reason: string;
    runnerId: string | null;
    agent: string | null;
    since: number;
  } | null;
  questions: { kind: string; status: string; createdAt: number }[];
  observations: ItemPhaseObservation[];
  work: {
    runnerId: string;
    generation: number;
    acknowledgedAt: number | null;
    live: boolean;
    reported: boolean;
  } | null;
  activity: ItemActivityFacts;
};

export type ItemPhaseFactSet = {
  items: Map<string, ItemPhaseFacts>;
  runnerNames: Map<string, string>;
};

export function* itemPhaseFactsForItemsSteps(
  q: Q,
  itemIds: readonly string[],
  now: number,
): Steps<ItemPhaseFactSet> {
  const ids = [...new Set(itemIds)];
  const found: ItemPhaseFactSet = { items: new Map(), runnerNames: new Map() };
  if (!ids.length) return found;
  const t = q.t;
  const items = yield* q.all(
    q.orm
      .select({
        id: t.workItem.id,
        state: t.workItem.state,
        version: t.workItem.version,
        createdAt: t.workItem.createdAt,
        currentRunId: t.workItem.currentRunId,
        workspaceId: t.workspace.id,
      })
      .from(t.workItem)
      .leftJoin(t.linearSession, eq(t.linearSession.sessionId, t.workItem.sessionKey))
      .leftJoin(t.workspace, eq(t.workspace.linearOrganizationId, t.linearSession.organizationId))
      .where(inArray(t.workItem.id, ids)),
  );
  if (!items.length) return found;
  const present = items.map((item) => item.id);
  const events = yield* q.all(
    q.orm
      .select({
        itemId: t.workItemEvent.itemId,
        version: t.workItemEvent.version,
        at: t.workItemEvent.at,
        event: t.workItemEvent.event,
        reason: t.workItemEvent.reason,
      })
      .from(t.workItemEvent)
      .innerJoin(
        t.workItem,
        and(
          eq(t.workItem.id, t.workItemEvent.itemId),
          eq(t.workItem.version, t.workItemEvent.version),
        ),
      )
      .where(inArray(t.workItemEvent.itemId, present)),
  );
  const holds = yield* q.all(
    q.orm
      .select({
        itemId: t.itemHold.itemId,
        reason: t.itemHold.reason,
        blockers: t.itemHold.blockers,
        pinnedRunnerId: t.itemHold.pinnedRunnerId,
        pinnedSince: t.itemHold.pinnedSince,
        overlapSince: t.itemHold.overlapSince,
        since: t.itemHoldInterval.startedAt,
      })
      .from(t.itemHold)
      .leftJoin(
        t.itemHoldInterval,
        and(eq(t.itemHoldInterval.itemId, t.itemHold.itemId), isNull(t.itemHoldInterval.endedAt)),
      )
      .where(inArray(t.itemHold.itemId, present)),
  );
  const positions = yield* q.all(
    q.orm
      .select({ itemId: t.queuePosition.itemId, position: t.queuePosition.position })
      .from(t.queuePosition)
      .where(inArray(t.queuePosition.itemId, present)),
  );
  const setupHolds = yield* q.all(
    q.orm
      .select({
        itemId: t.runnerSetupHold.itemId,
        reason: t.runnerSetupHold.reason,
        runnerId: t.runnerSetupHold.runnerId,
        agent: t.runnerSetupHold.agent,
        since: t.runnerSetupHold.since,
      })
      .from(t.runnerSetupHold)
      .where(inArray(t.runnerSetupHold.itemId, present)),
  );
  const questions = yield* q.all(
    q.orm
      .select({
        itemId: t.question.itemId,
        kind: t.question.kind,
        status: t.question.status,
        createdAt: t.question.createdAt,
      })
      .from(t.question)
      .where(
        and(
          inArray(t.question.itemId, present),
          inArray(t.question.status, ["open", "queued"]),
          isNull(t.question.cancelledAt),
        ),
      )
      .orderBy(t.question.createdAt, t.question.id),
  );
  const observations = yield* itemPhaseObservationsForItemsSteps(q, present);
  const runIds = items.flatMap((item) => (item.currentRunId ? [item.currentRunId] : []));
  const work = runIds.length
    ? yield* q.all(
        q.orm
          .select({
            runId: t.runnerWork.runId,
            runnerId: t.runnerWork.runnerId,
            generation: t.runnerWork.generation,
            leaseUntil: t.runnerWork.leaseUntil,
            endedAt: t.runnerWork.endedAt,
            consumedSequence: t.runnerWork.consumedSequence,
            acknowledgedAt: t.runnerCommand.acknowledgedAt,
          })
          .from(t.runnerWork)
          .leftJoin(t.runnerCommand, eq(t.runnerCommand.id, t.runnerWork.commandId))
          .where(inArray(t.runnerWork.runId, runIds)),
      )
    : [];
  const activity = yield* itemActivityFactsForItemsSteps(q, items, now);
  const runnerIds = new Set<string>();
  for (const row of work) runnerIds.add(row.runnerId);
  for (const row of holds) if (row.pinnedRunnerId) runnerIds.add(row.pinnedRunnerId);
  for (const row of setupHolds) if (row.runnerId) runnerIds.add(row.runnerId);
  for (const list of observations.values())
    for (const row of list)
      if (typeof row.context?.runnerId === "string") runnerIds.add(row.context.runnerId);
  if (runnerIds.size)
    for (const row of yield* q.all(
      q.orm
        .select({ id: t.runner.id, name: t.runner.name })
        .from(t.runner)
        .where(inArray(t.runner.id, [...runnerIds])),
    ))
      found.runnerNames.set(row.id, row.name);
  const cutoff = runnerLeaseCutoff(now);
  for (const item of items) {
    const event = events.find((row) => row.itemId === item.id);
    const hold = holds.find((row) => row.itemId === item.id);
    const setup = setupHolds.find((row) => row.itemId === item.id);
    const current = item.currentRunId
      ? work.find((row) => row.runId === item.currentRunId)
      : undefined;
    found.items.set(item.id, {
      item,
      entry: event ? { at: event.at, event: event.event, reason: event.reason } : null,
      hold: hold
        ? {
            reason: hold.reason,
            blockers: Array.isArray(hold.blockers)
              ? hold.blockers.filter((value): value is string => typeof value === "string")
              : [],
            pinnedRunnerId: hold.pinnedRunnerId,
            pinnedSince: hold.pinnedSince,
            overlapSince: hold.overlapSince,
            since: hold.since,
          }
        : null,
      queuePosition: positions.find((row) => row.itemId === item.id)?.position ?? null,
      setupHold: setup
        ? { reason: setup.reason, runnerId: setup.runnerId, agent: setup.agent, since: setup.since }
        : null,
      questions: questions
        .filter((row) => row.itemId === item.id)
        .map(({ kind, status, createdAt }) => ({ kind, status, createdAt })),
      observations: observations.get(item.id) ?? [],
      work: current
        ? {
            runnerId: current.runnerId,
            generation: current.generation,
            acknowledgedAt: current.acknowledgedAt,
            live: current.endedAt === null && current.leaseUntil > cutoff,
            reported: current.consumedSequence > 0,
          }
        : null,
      activity: activity.get(item.id)!,
    });
  }
  return found;
}
