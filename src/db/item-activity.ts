import { and, eq, gt, isNull, inArray, like, or } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { type Q } from "./db";
import { runnerCapacityWait, type WorkItemRecord } from "./items";
import { jsonField } from "./json-text";
import { RUNNER_ONLINE_MS, runnerLeaseCutoff } from "./runner-lease";
import { itemWorkRunsSteps } from "./turn-executions";
import { usagePausesSteps, type UsagePause } from "./usage-pause";

export type ItemActivityFacts = {
  liveRunner: string | null;
  pinnedRunner: string | null;
  liveJob: boolean;
  ciWaitSince: number | null;
  slotWait: { since: number | null; runners: string[]; model?: boolean } | null;
  usagePause: UsagePause | null;
  heldSince: number | null;
};

export function* itemActivityFactsSteps(
  q: Q,
  item: Pick<WorkItemRecord, "id" | "currentRunId" | "version">,
  now: number,
) {
  return (yield* itemActivityFactsForItemsSteps(q, [item], now)).get(item.id)!;
}

export function* itemActivityFactsForItemsSteps(
  q: Q,
  items: readonly Pick<WorkItemRecord, "id" | "currentRunId" | "version">[],
  now: number,
) {
  const { waitRecord, job, runner, runnerWork, workExecution } = q.t;
  const itemIds = items.map((item) => item.id);
  const works = yield* itemWorkRunsSteps(q, items);
  const runIds = [...works.values()].filter((runId) => runId !== null);
  const work = new Map(
    (yield* q.all(
      q.orm
        .select({
          runId: runnerWork.runId,
          name: runner.name,
          endedAt: runnerWork.endedAt,
          leaseUntil: runnerWork.leaseUntil,
        })
        .from(runnerWork)
        .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
        .where(inArray(runnerWork.runId, runIds)),
    )).map((row) => [row.runId, row]),
  );
  const executions = new Map(
    (yield* q.all(
      q.orm
        .select({
          itemId: workExecution.itemId,
          name: runner.name,
          endedAt: runnerWork.endedAt,
          leaseUntil: runnerWork.leaseUntil,
        })
        .from(workExecution)
        .innerJoin(runnerWork, eq(runnerWork.executionId, workExecution.executionId))
        .innerJoin(runner, eq(runner.id, runnerWork.runnerId))
        .where(and(inArray(workExecution.itemId, itemIds), isNull(runnerWork.endedAt))),
    )).map((row) => [row.itemId, row]),
  );
  const jobs = yield* q.all(
    q.orm
      .select({
        itemId: jsonField(job.payload, "itemId"),
        status: job.status,
        itemVersion: job.itemVersion,
        queue: job.queue,
        lockedUntil: job.lockedUntil,
        lockedBy: job.lockedBy,
        attempts: job.attempts,
        payload: job.payload,
      })
      .from(job)
      .where(
        and(
          inArray(jsonField(job.payload, "itemId"), itemIds),
          inArray(job.status, ["pending", "running"]),
          or(
            inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify]),
            like(job.queue, `${JOB_KIND.reverify}.%`),
          ),
        ),
      ),
  );
  const held = new Map(
    (yield* q.all(
      q.orm
        .select({ itemId: waitRecord.itemId, since: waitRecord.since })
        .from(waitRecord)
        .where(and(inArray(waitRecord.itemId, itemIds), eq(waitRecord.reason, "item_clock"))),
    )).map((row) => [row.itemId, row.since]),
  );
  const pauses = yield* usagePausesSteps(q, runIds);
  const facts = new Map<string, ItemActivityFacts>();
  for (const item of items) {
    let liveJob = false;
    let ciWaitSince: number | null = null;
    let slotWait: ItemActivityFacts["slotWait"] = null;
    for (const row of jobs) {
      if (row.itemId !== item.id) continue;
      const payload = row.payload as {
        verificationWaitRunId?: string;
        awakeWait?: { kind?: string; worker?: string; attempt?: number; since?: number };
      };
      const claimed = row.status === "running" && (row.lockedUntil ?? 0) > now;
      if (
        !claimed &&
        row.itemVersion !== item.version &&
        !(row.itemVersion === null && row.queue !== JOB_KIND.reverify) &&
        !(
          row.queue === JOB_KIND.reverify &&
          item.currentRunId &&
          payload.verificationWaitRunId === item.currentRunId
        )
      )
        continue;
      const wait = payload.awakeWait;
      const waits =
        claimed && wait?.worker === row.lockedBy && wait?.attempt === row.attempts
          ? wait?.kind
          : null;
      if (waits === "ci" && typeof wait?.since === "number")
        ciWaitSince = Math.max(ciWaitSince ?? wait.since, wait.since);
      const capacity = runnerCapacityWait(payload);
      if (capacity && !claimed)
        slotWait = {
          since: capacity.since,
          ...(!capacity.runnerFault && (capacity.modelProbe || capacity.reason)
            ? { model: true }
            : {}),
          runners: yield* runnerNamesSteps(q, capacity.runnerIds, now),
        };
      else if (waits === "runner") slotWait ??= { since: null, runners: [] };
      else if (claimed && !waits) liveJob = true;
    }
    const runId = works.get(item.id)!;
    const current = runId === null ? undefined : work.get(runId);
    const execution = executions.get(item.id);
    const live = [current, execution].find(
      (row) => row && row.endedAt === null && row.leaseUntil > runnerLeaseCutoff(now),
    );
    facts.set(item.id, {
      liveRunner: live?.name ?? null,
      pinnedRunner: current?.name ?? execution?.name ?? null,
      liveJob,
      ciWaitSince,
      slotWait,
      usagePause: runId === null ? null : (pauses.get(runId) ?? null),
      heldSince: held.get(item.id) ?? null,
    });
  }
  return facts;
}

function* runnerNamesSteps(q: Q, ids: readonly string[], now: number) {
  if (!ids.length) return [];
  const { runner } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ name: runner.name })
      .from(runner)
      .where(
        and(
          inArray(runner.id, [...ids]),
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          gt(runner.lastSeenAt, now - RUNNER_ONLINE_MS),
        ),
      ),
  );
  return rows.map((row) => row.name);
}
