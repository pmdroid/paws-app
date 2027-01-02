import { isAtSql, workAt } from "./work-at";
import { itemKeySql } from "./item-key";
import { and, asc, eq, gt, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import {
  CLOSEOUT_WAITS,
  slotWait,
  type SlotWait,
  type WaitReason,
  type WorkItemState,
  type WorkAt,
} from "../core";
import { schedulerWaitFilter } from "./wait-record";
import { type Q, type Steps } from "./db";
import type { ItemHoldReason, QueueHold } from "./item-hold";
import { itemPhaseObservationsSteps, type ItemPhaseObservation } from "./item-phase-observations";
import { itemStateSinceSql } from "./item-state-since";
import { providerLabel, loginsWanted } from "./inference-route";
import { agentLabel } from "./agent-id";
import { jsonField } from "./json-text";
import { runnerLeaseCutoff } from "./runner-lease";
import { type RunnerSetupHold } from "./runner-setup-hold";
import { usagePausesSteps } from "./usage-pause";
import { workspacePaidItemsSteps } from "./work-payer";

export type ItemPhaseItem = {
  id: string;
  identifier: string;
  state: WorkItemState;
  at: WorkAt | null;
  version: number;
  currentRunId: string | null;
  createdAt: number;
  stateSince: number | null;
  workspaceId: string | null;
};

export type ItemPhaseHold = {
  blockers: string[];
  slot?: SlotWait;
  since: number | null;
} & (
  | { reason: ItemHoldReason; queueLine?: undefined }
  | { reason: QueueHold["reason"]; queueLine: string }
);

export type ItemPhaseSources = {
  items: ItemPhaseItem[];
  live: Set<string>;
  setupHolds: Map<
    string,
    {
      reason: RunnerSetupHold["reason"];
      agent: string | null;
      key: string;
      runnerName: string | null;
      since: number;
      workspacePays: boolean;
      // Invariant: True when the work needs a provider's API key and not the agent's own sign-in.
      wants: { plan: boolean; key: boolean };
    }
  >;
  holds: Map<string, ItemPhaseHold>;
  closeoutWaits: Map<string, { reason: WaitReason; line: string; since: number }>;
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
  const { workItem: i, linearSession: s, workspace: w } = q.t;
  const { agentWait, runnerCommand, workExecution } = q.t;
  const { job, runnerWork, runner, runnerSetupHold, waitRecord, itemHoldInterval, queuePosition } =
    q.t;
  const ids = [...itemIds];
  const items = (yield* q.all(
    q.orm
      .select({
        id: i.id,
        identifier: itemKeySql(i),
        state: i.state,
        at: workAt(q, i),
        version: i.version,
        currentRunId: i.currentRunId,
        createdAt: i.createdAt,
        stateSince: itemStateSinceSql(q),
        workspaceId: w.id,
      })
      .from(i)
      .leftJoin(s, eq(s.sessionId, i.sessionKey))
      .leftJoin(w, eq(w.linearOrganizationId, s.organizationId))
      .where(inArray(i.id, ids)),
  )) as ItemPhaseItem[];
  const owners = yield* workWorkspacesSteps(
    q,
    items.filter((item) => item.workspaceId === null).map((item) => item.id),
  );
  for (const item of items) item.workspaceId ??= owners.get(item.id) ?? null;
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
      .leftJoin(workExecution, eq(workExecution.executionId, runnerWork.executionId))
      .innerJoin(i, or(eq(i.currentRunId, runnerWork.runId), eq(i.id, workExecution.itemId)))
      .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
      .leftJoin(runnerCommand, eq(runnerCommand.id, runnerWork.commandId))
      .leftJoin(
        agentWait,
        and(eq(agentWait.runId, runnerWork.runId), eq(agentWait.generation, runnerWork.generation)),
      )
      .where(and(inArray(i.id, ids), isNull(runnerWork.endedAt)))
      .orderBy(asc(runnerWork.executionId)),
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
        agent: runnerSetupHold.agent,
        provider: runnerSetupHold.provider,
        runnerName: runner.name,
        since: runnerSetupHold.since,
      })
      .from(runnerSetupHold)
      .leftJoin(
        runner,
        and(
          eq(runner.id, runnerSetupHold.runnerId),
          isNull(runner.revokedAt),
          ne(runner.status, "revoked"),
        ),
      )
      .where(inArray(runnerSetupHold.itemId, ids)),
  );
  const unsigned = setupHolds.filter(
    ({ reason }) => reason === "no-agent-account" || reason === "sign-in-expired",
  );
  const workspacePays = yield* workspacePaidItemsSteps(
    q,
    unsigned.map((hold) => hold.itemId),
  );
  const holds = yield* q.all(
    q.orm
      .select({
        itemId: waitRecord.itemId,
        reason: waitRecord.reason,
        detail: waitRecord.detail,
        line: waitRecord.line,
        since: waitRecord.since,
        intervalSince: itemHoldInterval.startedAt,
      })
      .from(waitRecord)
      .innerJoin(q.t.workItem, eq(q.t.workItem.id, waitRecord.itemId))
      .leftJoin(
        itemHoldInterval,
        and(eq(itemHoldInterval.itemId, waitRecord.itemId), isNull(itemHoldInterval.endedAt)),
      )
      .where(
        and(
          inArray(waitRecord.itemId, ids),
          or(schedulerWaitFilter(q), isAtSql(q, q.t.workItem, "closeout", "delivery")),
        ),
      ),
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
      setupHolds.map(({ itemId, provider, ...hold }) => [
        itemId,
        {
          ...hold,
          key: provider ? providerLabel(q, provider) : agentLabel(q, hold.agent ?? "agent"),
          workspacePays: workspacePays.has(itemId),
          wants: loginsWanted(q, {
            agent: hold.agent ?? "",
            provider: provider ?? undefined,
            workspace: workspacePays.has(itemId),
          }),
        },
      ]),
    ),
    closeoutWaits: new Map(
      holds
        .filter((row) => Object.hasOwn(CLOSEOUT_WAITS, row.reason))
        .map((row) => [row.itemId, row]),
    ),
    holds: new Map(
      holds
        .filter((row) => row.detail.scheduler === true)
        .map(({ itemId, reason, detail, since, intervalSince, line }) => [
          itemId,
          {
            since: intervalSince ?? since,
            ...(detail.blockers
              ? { reason: (detail.hold ?? reason) as ItemHoldReason }
              : { reason: reason as QueueHold["reason"], queueLine: line }),
            blockers: (detail.blockers ?? []) as string[],
            slot: slotWait(detail.slot),
          },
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
  const owners = yield* workWorkspacesSteps(
    q,
    rows.filter((row) => row.workspaceId === null).map((row) => row.id),
  );
  return new Map(rows.map((row) => [row.id, row.workspaceId ?? owners.get(row.id) ?? null]));
}

/* Why: Work with no tracker session belongs to the workspace it was started in, or to the only
 * workspace when there is one, as the dashboard decides who sees it. Without this, work started
 * from the dashboard or another issue source had no current phase at all.
 */
function* workWorkspacesSteps(q: Q, itemIds: readonly string[]): Steps<Map<string, string | null>> {
  if (itemIds.length === 0) return new Map();
  const { workItem, workStart, workspace } = q.t;
  const unlinked = yield* q.all(
    q.orm
      .select({ itemId: workItem.id, workspaceId: workStart.workspaceId })
      .from(workItem)
      .leftJoin(workStart, eq(workStart.itemId, workItem.id))
      .where(and(inArray(workItem.id, [...itemIds]), isNull(workItem.sessionKey))),
  );
  const all = yield* q.all(q.orm.select({ id: workspace.id }).from(workspace).limit(2));
  const only = all.length === 1 ? all[0]!.id : null;
  return new Map(unlinked.map((row) => [row.itemId, row.workspaceId ?? only]));
}
