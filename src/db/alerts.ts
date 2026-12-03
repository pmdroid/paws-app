import {
  and,
  asc,
  countDistinct,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  max,
  min,
  ne,
  notExists,
  or,
  sql,
  sum,
} from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { JOB_KIND } from "../core";
import type { CloseoutFailedTests } from "./closeout-progress";
import { type Q, type Steps } from "./db";
import { syncCursorSteps } from "./inbox-rows";
import { getWorkItemSteps } from "./items";
import { itemsForLinearIssueSteps } from "./work-item-fields";
import { jsonItemId } from "./jobs";
import { jsonField, jsonText } from "./json-text";
import { activeRunnerIdsSteps, runnerOccupancySteps } from "./runner-capacity";
import { runnerLeaseCutoff } from "./runner-lease";
import type { FixTriggers } from "./fix-records";
import type { StartupFailure } from "./startup-pause";
import type { QueueWaitingFor } from "./runner-verdicts";

export function* issueVmSetupFactsSteps(q: Q, workspaceId: string, since: number, stalled: number) {
  const { issueVm: vm, issueVmAwake: awake } = q.t;
  const firstAwake = q.orm
    .select({ at: min(awake.startedAt) })
    .from(awake)
    .where(eq(awake.issueVmId, vm.id));
  const setupAt = sql<number | null>`(${firstAwake})`.mapWith(Number);
  return yield* q.all(
    q.orm
      .select({ ...getTableColumns(vm), setupAt })
      .from(vm)
      .where(
        and(
          eq(vm.workspaceId, workspaceId),
          or(
            and(eq(vm.state, "creating"), lt(vm.createdAt, stalled)),
            and(inArray(vm.state, ["failed", "awake"]), gte(vm.stateAt, since)),
            gte(setupAt, since),
          ),
        ),
      )
      .orderBy(desc(vm.stateAt), asc(vm.id)),
  );
}

export function* agentQuotaStopsSteps(q: Q, workspaceId: string, from: number, now: number) {
  const { runnerExecutionUsage: turn, runner, runnerCommandAccount, agentAccount } = q.t;
  return yield* q.all(
    q.orm
      .select({
        agent: turn.agent,
        at: turn.endedAt,
        label: agentAccount.label,
        resetsAt: turn.resetsAt,
      })
      .from(turn)
      .innerJoin(runner, eq(turn.runnerId, runner.id))
      .leftJoin(runnerCommandAccount, eq(turn.commandId, runnerCommandAccount.commandId))
      .leftJoin(agentAccount, eq(runnerCommandAccount.accountId, agentAccount.id))
      .where(
        and(
          eq(runner.workspaceId, workspaceId),
          eq(turn.outcome, "quota_exhausted"),
          gte(turn.endedAt, from),
          lte(turn.endedAt, now),
        ),
      )
      .orderBy(desc(turn.endedAt)),
  );
}

export function* questionAlertFactsSteps(q: Q, from: number, now: number, infra: string[]) {
  const { question, workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({
        identifier: workItem.linearIdentifier,
        reason: question.reason,
        body: question.body,
        createdAt: question.createdAt,
      })
      .from(question)
      .innerJoin(workItem, eq(workItem.id, question.itemId))
      .where(
        and(
          eq(question.status, "open"),
          isNull(question.cancelledAt),
          lte(question.createdAt, now),
          or(gte(question.createdAt, from), inArray(question.reason, infra)),
        ),
      )
      .orderBy(asc(question.createdAt), asc(question.id)),
  );
}

export function* closeoutAlertFactsSteps(q: Q, from: number, now: number) {
  const { closeoutCheckHold: hold, fixRecord: fix, runnerExecutionUsage: turn, agentUsage } = q.t;
  const next = alias(fix, "next_fix");
  const holds = yield* q.all(q.orm.select().from(hold).where(isNotNull(hold.line)));
  const rounds = yield* q.all(
    q.orm
      .select({
        repository: fix.repository,
        triggers: fix.triggers,
        since: fix.startedAt,
        tokens: sum(agentUsage.totalTokens),
      })
      .from(fix)
      .leftJoin(next, and(eq(next.itemId, fix.itemId), eq(next.round, sql`${fix.round} + 1`)))
      .leftJoin(
        turn,
        and(
          eq(turn.itemId, fix.itemId),
          eq(turn.role, "implementer"),
          eq(turn.purpose, "work"),
          gte(turn.startedAt, fix.startedAt),
          lt(turn.startedAt, sql`least(${next.startedAt}, ${fix.endedAt}, ${now + 1})`),
        ),
      )
      .leftJoin(agentUsage, eq(agentUsage.commandId, turn.commandId))
      .where(and(eq(fix.reason, "findings"), gte(fix.startedAt, from), lte(fix.startedAt, now)))
      .groupBy(fix.id),
  );
  return {
    holds: holds.map((row) => ({ ...row, failures: row.failures as StartupFailure[] })),
    rounds: rounds.map((row) => ({ ...row, checks: (row.triggers as FixTriggers).closeoutChecks })),
  };
}

export function* reviewerFailuresSteps(q: Q, from: number, now: number) {
  const { job } = q.t;
  const agent = jsonField(job.payload, "reviewerFailure", "agent");
  const model = jsonField(job.payload, "reviewerFailure", "model");
  const message = jsonField(job.payload, "reviewerFailure", "message");
  const count = countDistinct(jsonField(job.payload, "itemId"));
  return yield* q.all(
    q.orm
      .select({ agent, model, message, count, since: min(job.finishedAt) })
      .from(job)
      .where(and(gte(job.finishedAt, from), lte(job.finishedAt, now), isNotNull(message)))
      .groupBy(agent, model, message)
      .having(gte(count, 3)),
  );
}

export type AlertWindows = { jobs: number; testTimeouts: number; deadOutbox: number };

export type AlertJobRow = {
  id: number;
  itemId: string;
  identifier: string | null;
  status: string;
  attempts: number;
  lastError: string | null;
  at: number;
};

export function* alertFactsSteps(q: Q, now: number, since: AlertWindows) {
  const { job, outbox, closeoutStep, workItem, workItemEvent } = q.t;
  const itemId = jsonItemId(sql`${job.payload}`);
  const jobs = yield* q.all(
    q.orm
      .select({
        id: job.id,
        itemId: sql<string>`${itemId}`,
        identifier: workItem.linearIdentifier,
        status: job.status,
        attempts: job.attempts,
        lastError: job.lastError,
        at: sql<number>`greatest(${job.createdAt}, coalesce(${job.finishedAt}, 0))`,
      })
      .from(job)
      .leftJoin(workItem, eq(workItem.id, itemId))
      .where(
        and(
          isNotNull(itemId),
          or(inArray(job.status, ["pending", "running"]), gte(job.finishedAt, since.jobs)),
        ),
      )
      .orderBy(desc(job.id)),
  );
  const testTimeouts = yield* q.all(
    q.orm
      .select({ finishedAt: closeoutStep.finishedAt })
      .from(closeoutStep)
      .where(
        and(
          eq(closeoutStep.stepId, "test"),
          eq(closeoutStep.timedOut, 1),
          gte(closeoutStep.finishedAt, since.testTimeouts),
        ),
      ),
  );
  const deadAt = sql<number>`greatest(${outbox.createdAt}, ${outbox.notBefore})`;
  const deadOutbox = yield* q.all(
    q.orm
      .select({ id: outbox.id, op: outbox.op, error: outbox.error, at: deadAt })
      .from(outbox)
      .where(and(eq(outbox.status, "dead"), gte(deadAt, since.deadOutbox)))
      .orderBy(outbox.id),
  );
  const queued = yield* q.one(
    q.orm.select({ id: workItem.id }).from(workItem).where(eq(workItem.state, "queued")).limit(1),
  );
  const lastQueued = yield* q.one(
    q.orm
      .select({ at: max(workItemEvent.at) })
      .from(workItemEvent)
      .where(or(eq(workItemEvent.fromState, "queued"), eq(workItemEvent.toState, "queued"))),
  );
  let freeSlots = 0;
  let capacity = 0;
  for (const runnerId of yield* activeRunnerIdsSteps(q, now)) {
    const occupancy = yield* runnerOccupancySteps(q, runnerId, now);
    capacity += occupancy.capacity;
    freeSlots += Math.max(0, occupancy.capacity - occupancy.occupied);
  }
  return {
    jobs: jobs.map((row) => ({ ...row, at: Number(row.at) })) as AlertJobRow[],
    testTimeouts: testTimeouts.map((row) => Number(row.finishedAt)),
    deadOutbox: deadOutbox.map((row) => ({ ...row, at: Number(row.at) })),
    queuedNow: queued !== undefined,
    lastQueuedAt: (lastQueued?.at ?? null) === null ? null : Number(lastQueued!.at),
    freeSlots,
    capacity,
  };
}

export function* runningAlertFactsSteps(q: Q, now: number) {
  const { workItem: item, workItemEvent: event, runnerWork: work, run, runnerEvent, runner } = q.t;
  const entered = q.orm
    .select({ at: event.at })
    .from(event)
    .where(
      and(eq(event.itemId, item.id), eq(event.toState, "running"), ne(event.fromState, "running")),
    )
    .orderBy(desc(event.version))
    .limit(1);
  const lastEvent = q.orm
    .select({ at: max(runnerEvent.receivedAt) })
    .from(runnerEvent)
    .where(eq(runnerEvent.runId, work.runId));
  return yield* q.all(
    q.orm
      .select({
        identifier: item.linearIdentifier,
        since: sql`coalesce((${entered}), ${item.createdAt})`.mapWith(Number),
        lease: work.runId,
        runnerName: runner.name,
        lastEventAt: sql<number | null>`(${lastEvent})`.mapWith(Number),
        runCreatedAt: run.createdAt,
      })
      .from(item)
      .leftJoin(
        work,
        and(
          eq(work.runId, item.currentRunId),
          isNull(work.endedAt),
          gt(work.leaseUntil, runnerLeaseCutoff(now)),
        ),
      )
      .leftJoin(run, eq(run.id, work.runId))
      .leftJoin(runner, eq(runner.id, work.runnerId))
      .where(eq(item.state, "running"))
      .orderBy(item.linearIdentifier, item.id),
  );
}

export type CloseoutTestFailureRow = {
  identifier: string;
  base: string;
  at: number;
  failedTests: { file?: string; name?: string }[];
  output: string;
  changedPaths: string[] | null;
};

export function* closeoutTestFailuresSteps(q: Q, since: number): Steps<CloseoutTestFailureRow[]> {
  const { candidateRisk, closeoutProgress, closeoutStep, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        identifier: workItem.linearIdentifier,
        base: closeoutProgress.base,
        at: closeoutStep.finishedAt,
        failedTests: jsonText(closeoutStep.failedTests),
        output: sql<string>`case when ${closeoutStep.failedTests} is null then ${closeoutStep.stderr} else '' end`,
        changedPaths: jsonText(candidateRisk.changedPaths),
      })
      .from(closeoutStep)
      .innerJoin(closeoutProgress, eq(closeoutProgress.id, closeoutStep.progressId))
      .innerJoin(workItem, eq(workItem.id, closeoutProgress.itemId))
      .leftJoin(
        candidateRisk,
        and(
          eq(candidateRisk.itemId, closeoutProgress.itemId),
          eq(candidateRisk.headSha, closeoutProgress.head),
        ),
      )
      .where(
        and(
          inArray(closeoutStep.state, ["failed", "exhausted"]),
          gte(closeoutStep.finishedAt, since),
          or(isNotNull(closeoutStep.failedTests), like(closeoutStep.stderr, "%FAIL %:%")),
        ),
      ),
  );
  return rows.map((row) => ({
    ...row,
    at: Number(row.at),
    failedTests:
      (JSON.parse(row.failedTests ?? "{}") as Pick<CloseoutFailedTests, "shown">).shown ?? [],
    changedPaths: JSON.parse(row.changedPaths ?? "null") as string[] | null,
  }));
}

export type CloseoutTestPass = { file: string; base: string; at: number };

export function* closeoutTestPassesSteps(
  q: Q,
  since: number,
  needles: readonly { file: string; needle: string }[],
): Steps<CloseoutTestPass[]> {
  const { closeoutProgress, closeoutStep } = q.t;
  const passes: CloseoutTestPass[] = [];
  for (const { file, needle } of needles) {
    const pattern = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    for (const row of yield* q.all(
      q.orm
        .select({ base: closeoutProgress.base, at: closeoutStep.finishedAt })
        .from(closeoutStep)
        .innerJoin(closeoutProgress, eq(closeoutProgress.id, closeoutStep.progressId))
        .where(
          and(
            eq(closeoutStep.state, "passed"),
            gte(closeoutStep.finishedAt, since),
            or(like(closeoutStep.stdout, pattern), like(closeoutStep.stderr, pattern)),
          ),
        ),
    ))
      passes.push({ file, base: row.base, at: Number(row.at) });
  }
  return passes;
}

export type OrphanedBlockerRow = {
  blocker: string;
  state: string;
  endedAt: number;
  blocked: string;
  heldSince: number;
};

export function* orphanedBlockerFactsSteps(q: Q): Steps<OrphanedBlockerRow[]> {
  const { itemHold, taskBlock, workItem, workItemEvent } = q.t;
  const holds = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        issueId: workItem.linearIssueId,
        identifier: workItem.linearIdentifier,
        createdAt: workItem.createdAt,
        blockers: jsonText(itemHold.blockers),
      })
      .from(itemHold)
      .innerJoin(workItem, eq(workItem.id, itemHold.itemId))
      .where(and(eq(itemHold.reason, "blocked"), eq(workItem.state, "queued"))),
  );
  if (holds.length === 0) return [];
  const edges = yield* q.all(
    q.orm
      .select()
      .from(taskBlock)
      .where(inArray(taskBlock.blockedLinearIssueId, [...new Set(holds.map((h) => h.issueId))])),
  );
  if (edges.length === 0) return [];
  const latest = new Map<string, { id: string; identifier: string; state: string }>();
  for (const row of yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        issueId: workItem.linearIssueId,
        identifier: workItem.linearIdentifier,
        state: workItem.state,
      })
      .from(workItem)
      .where(
        inArray(workItem.linearIssueId, [...new Set(edges.map((e) => e.blockerLinearIssueId))]),
      )
      .orderBy(desc(workItem.createdAt), desc(workItem.id)),
  ))
    if (!latest.has(row.issueId)) latest.set(row.issueId, row);
  const lastAt = function* (itemId: string, state: string) {
    const row = yield* q.one(
      q.orm
        .select({ at: max(workItemEvent.at) })
        .from(workItemEvent)
        .where(and(eq(workItemEvent.itemId, itemId), eq(workItemEvent.toState, state))),
    );
    return row?.at == null ? null : Number(row.at);
  };
  const rows: OrphanedBlockerRow[] = [];
  for (const hold of holds) {
    const named = new Set(JSON.parse(hold.blockers) as string[]);
    for (const edge of edges) {
      const blocker = latest.get(edge.blockerLinearIssueId);
      const ended = blocker?.state === "cancelled" || blocker?.state === "failed";
      if (edge.blockedLinearIssueId !== hold.issueId || !ended || !named.has(blocker.identifier))
        continue;
      rows.push({
        blocker: blocker.identifier,
        state: blocker.state,
        endedAt: (yield* lastAt(blocker.id, blocker.state)) ?? 0,
        blocked: hold.identifier,
        heldSince: (yield* lastAt(hold.id, "queued")) ?? Number(hold.createdAt),
      });
    }
  }
  return rows;
}

export function* redelegationFailuresSteps(q: Q) {
  const { job } = q.t;
  const dead = yield* q.all(
    q.orm
      .select({ payload: job.payload, reason: job.lastError, since: job.finishedAt })
      .from(job)
      .where(and(eq(job.queue, "linear.redelegation"), eq(job.status, "dead"))),
  );
  const failures = [];
  for (const { payload, reason, since } of dead) {
    const { issueId, delegatedAtMs } = payload as { issueId: string; delegatedAtMs: number };
    if (reason === null || since === null) continue;
    if ((yield* syncCursorSteps(q, `delegated:${issueId}`)) !== delegatedAtMs) continue;
    const [latest] = yield* itemsForLinearIssueSteps(q, issueId);
    if (latest?.state !== "cancelled" || latest.createdAt > delegatedAtMs) continue;
    const item = yield* getWorkItemSteps(q, latest.id);
    if (item) failures.push({ identifier: item.linearIdentifier, reason, since });
  }
  return failures;
}

export function* admittedRunnerVersionsSteps(q: Q) {
  const { runner, runnerHostStatus } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: runner.id, name: runner.name, version: runnerHostStatus.runnerVersion })
      .from(runner)
      .innerJoin(runnerHostStatus, eq(runnerHostStatus.runnerId, runner.id))
      .where(and(eq(runner.status, "active"), isNull(runner.revokedAt)))
      .orderBy(runner.id),
  );
}

export type ExportedAlertRow = {
  key: string;
  severity: string;
  title: string;
  detail: string;
  since: number;
  count: number;
};

export function* exportedAlertsSteps(q: Q) {
  return yield* q.all(q.orm.select().from(q.t.exportedAlert));
}

export function* observeAlertsSteps(
  q: Q,
  change: {
    raised: readonly ExportedAlertRow[];
    gone: readonly string[];
    events: readonly (ExportedAlertRow & { eventId: string; event: string })[];
    now: number;
  },
) {
  const { exportedAlert: e, alertEvent } = q.t;
  return yield* q.transaction(function* (tx) {
    const changed = new Set<string>();
    if (change.gone.length > 0)
      for (const row of yield* tx.all(
        tx.orm
          .delete(e)
          .where(inArray(e.key, [...change.gone]))
          .returning(),
      ))
        changed.add(row.key);
    if (change.raised.length > 0)
      for (const row of yield* tx.all(
        tx.orm
          .insert(e)
          .values([...change.raised])
          .onConflictDoNothing()
          .returning(),
      ))
        changed.add(row.key);
    const events = change.events.filter((row) => changed.has(row.key));
    if (events.length > 0)
      yield* tx.exec(
        tx.orm.insert(alertEvent).values(events.map((row) => ({ ...row, observedAt: change.now }))),
      );
  });
}

function alertDelivery(q: Q, destination: string) {
  const { alertEvent, alertEventDelivery: d } = q.t;
  return q.orm
    .select({ id: d.eventRowId })
    .from(d)
    .where(and(eq(d.eventRowId, alertEvent.id), eq(d.destination, destination)));
}

export function* pendingAlertEventsSteps(q: Q, destination: string, limit: number) {
  const { alertEvent } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(alertEvent)
      .where(notExists(alertDelivery(q, destination)))
      .orderBy(asc(alertEvent.id))
      .limit(limit),
  );
}

export function* deliveredAlertEventsSteps(q: Q, destination: string, ids: readonly number[]) {
  if (ids.length > 0) {
    const deliveredAt = Date.now();
    yield* q.exec(
      q.orm
        .insert(q.t.alertEventDelivery)
        .values(ids.map((eventRowId) => ({ eventRowId, destination, deliveredAt })))
        .onConflictDoNothing(),
    );
  }
}

export function* pruneAlertEventsSteps(q: Q, destinations: readonly string[], before: number) {
  const { alertEvent } = q.t;
  const delivered = destinations.map((destination) => exists(alertDelivery(q, destination)));
  yield* q.exec(
    q.orm.delete(alertEvent).where(and(lt(alertEvent.observedAt, before), ...delivered)),
  );
}

export type QuotaExhaustionFacts = {
  accounts: {
    agent: string;
    accountId: string;
    label: string;
    resetsAt: number | null;
    since: number;
  }[];
  paused: { agent: string; identifier: string }[];
  queued: { identifier: string; waitingFor: QueueWaitingFor | null }[];
};

export function* quotaExhaustionFactsSteps(q: Q): Steps<QuotaExhaustionFacts> {
  const { agentAccount: a, agentAccountBinding: b, agentAccountHealth: h } = q.t;
  const { queuePosition, usagePause, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        agent: h.agent,
        accountId: a.id,
        label: a.label,
        resetsAt: h.resetsAt,
        since: h.observedAt,
      })
      .from(h)
      .leftJoin(b, and(eq(h.scope, "binding"), eq(b.id, h.scopeId)))
      .innerJoin(a, eq(a.id, sql`coalesce(${b.accountId}, ${h.scopeId})`))
      .where(and(eq(h.kind, "quota"), eq(h.state, "exhausted")))
      .orderBy(desc(h.resetsAt), asc(h.observedAt)),
  );
  const accounts = new Map<string, QuotaExhaustionFacts["accounts"][number]>();
  for (const row of rows)
    if (!accounts.has(`${row.agent}:${row.accountId}`))
      accounts.set(`${row.agent}:${row.accountId}`, row);
  if (accounts.size === 0) return { accounts: [], paused: [], queued: [] };
  const paused = yield* q.all(
    q.orm
      .select({ agent: usagePause.agent, identifier: workItem.linearIdentifier })
      .from(usagePause)
      .innerJoin(workItem, eq(workItem.currentRunId, usagePause.runId)),
  );
  const queued = (yield* q.all(
    q.orm
      .select({ identifier: workItem.linearIdentifier, waitingFor: queuePosition.waitingFor })
      .from(queuePosition)
      .innerJoin(workItem, eq(workItem.id, queuePosition.itemId))
      .where(eq(workItem.state, "queued")),
  )) as QuotaExhaustionFacts["queued"];
  return { accounts: [...accounts.values()], paused, queued };
}

export type SubscriptionMismatch = {
  accountId: string;
  agent: string;
  runnerId: string;
  runner: string;
  since: number;
  others: string[];
};

export function* subscriptionMismatchFactsSteps(
  q: Q,
  workspaceId?: string,
): Steps<SubscriptionMismatch[]> {
  const { agentAccount: a, agentAccountBinding: b, agentAccountHealth: h, runner: r } = q.t;
  const marked = q.orm
    .select({ id: b.accountId })
    .from(h)
    .innerJoin(b, eq(b.id, h.scopeId))
    .where(eq(h.kind, "subscription"));
  const rows = yield* q.all(
    q.orm
      .select({
        accountId: b.accountId,
        agent: b.agent,
        runnerId: r.id,
        runner: r.name,
        since: h.observedAt,
      })
      .from(b)
      .innerJoin(a, eq(a.id, b.accountId))
      .innerJoin(r, eq(r.id, b.runnerId))
      .leftJoin(h, and(eq(h.kind, "subscription"), eq(h.scopeId, b.id)))
      .where(
        and(
          inArray(b.accountId, marked),
          workspaceId === undefined ? undefined : eq(a.workspaceId, workspaceId),
          isNull(b.removedAt),
          isNull(a.removedAt),
          isNull(r.revokedAt),
        ),
      )
      .orderBy(asc(r.name), asc(r.id)),
  );
  return rows.flatMap((row) =>
    row.since === null
      ? []
      : [
          {
            ...row,
            since: row.since,
            others: rows
              .filter((other) => other.accountId === row.accountId && other.since === null)
              .map((other) => other.runner),
          },
        ],
  );
}

export type MergeStallFacts = {
  waiting: { identifier: string; since: number; hold: string | null }[];
  lastMergeAt: number | null;
  mainFailedChecks: string[] | null;
};

function mergeHold(lastError: string | null, payload: string): string | null {
  const parsed = JSON.parse(payload) as {
    mergeFailure?: { message?: unknown };
    mergeWait?: { message?: unknown };
  };
  const failure = parsed.mergeFailure?.message;
  const wait = parsed.mergeWait?.message;
  if (typeof failure === "string") return failure;
  return lastError ?? (typeof wait === "string" ? wait : null);
}

export function* mergeStallFactsSteps(q: Q): Steps<MergeStallFacts> {
  const { job, mergeQueueEntry: m, pullCiFailure: f, setting, workItem: w, workItemEvent: e } = q.t;
  const merged = yield* q.one(
    q.orm
      .select({ at: max(e.at) })
      .from(e)
      .where(eq(e.toState, "merged")),
  );
  const lastMergeAt = merged?.at == null ? null : Number(merged.at);
  const items = yield* q.all(
    q.orm
      .select({ id: w.id, identifier: w.linearIdentifier, readyAt: m.readyAt })
      .from(w)
      .leftJoin(m, eq(m.itemId, w.id))
      .where(
        and(
          eq(w.cancelRequested, 0),
          or(eq(w.state, "merge_queue"), and(eq(w.state, "verifying"), isNotNull(m.itemId))),
        ),
      ),
  );
  if (items.length === 0) return { waiting: [], lastMergeAt, mainFailedChecks: null };
  const itemId = jsonItemId(sql`${job.payload}`);
  const holds = new Map<string, string | null>();
  for (const row of yield* q.all(
    q.orm
      .select({
        itemId: sql<string>`${itemId}`,
        lastError: job.lastError,
        payload: jsonText(job.payload),
      })
      .from(job)
      .where(
        and(
          or(eq(job.queue, JOB_KIND.merge), like(job.queue, `${JOB_KIND.merge}.%`)),
          inArray(
            itemId,
            items.map((item) => item.id),
          ),
        ),
      )
      .orderBy(desc(job.id)),
  ))
    if (!holds.has(row.itemId)) holds.set(row.itemId, mergeHold(row.lastError, row.payload));
  const waiting: MergeStallFacts["waiting"] = [];
  for (const item of items) {
    const entered = yield* q.one(
      q.orm
        .select({ at: max(e.at) })
        .from(e)
        .where(and(eq(e.itemId, item.id), eq(e.toState, "merge_queue"))),
    );
    const since = item.readyAt ?? entered?.at ?? null;
    if (since === null) continue;
    waiting.push({
      identifier: item.identifier,
      since: Number(since),
      hold: holds.get(item.id) ?? null,
    });
  }
  const failures = yield* q.all(
    q.orm
      .select({ checks: jsonText(f.failedChecks) })
      .from(f)
      .where(gte(f.observedAt, lastMergeAt ?? 0)),
  );
  const names = failures.flatMap((row) =>
    (JSON.parse(row.checks) as { name: string; failsOnBase?: boolean }[])
      .filter((check) => check.failsOnBase)
      .map((check) => check.name),
  );
  const slowed = yield* q.one(
    q.orm
      .select({ key: setting.key })
      .from(setting)
      .where(and(like(setting.key, "merge.batch:%"), like(setting.value, '%"slowed":true%')))
      .limit(1),
  );
  return {
    waiting,
    lastMergeAt,
    mainFailedChecks: names.length > 0 || slowed ? [...new Set(names)].sort() : null,
  };
}

type RunTraits = Record<"runner" | "account" | "profile", string | null>;
type OccurrenceText = Record<"itemId" | "identifier" | "text", string>;
export type FailureOccurrence = OccurrenceText & RunTraits & { at: number };
const NO_RUN: RunTraits = { runner: null, account: null, profile: null };

const ERROR_QUESTION_KINDS = ["closeout-help", "runner-wait", "runner-repository"];

export function* failureOccurrencesSteps(q: Q, since: number): Steps<FailureOccurrence[]> {
  const { agentAccount, closeoutRecovery, outbox, question, runProfile, runner } = q.t;
  const { itemPullRequest, run, runnerCommandAccount, runnerWork, workItem, workItemEvent } = q.t;
  const profile = sql`(${runProfile.snapshot}->'profiles'->'implementer')`;
  const body = sql`coalesce(${outbox.payload}->>'body', '')`;
  const line = itemPullRequest.openFindingsLine;
  const runAt = (at: AnyColumn) =>
    sql<
      string | null
    >`(select ${run.id} from ${run} where ${run.itemId} = ${workItem.id} and ${run.createdAt} <= ${at} order by ${run.createdAt} desc, ${run.id} desc limit 1)`;
  const failedAt = q.orm
    .select({ one: sql`1` })
    .from(workItemEvent)
    .where(
      sql`${workItemEvent.itemId} = ${workItem.id} and ${workItemEvent.at} = ${outbox.createdAt} and ${workItemEvent.toState} = 'failed' and ${workItemEvent.event} <> 'answer_stopped' and ${workItemEvent.reason} not like 'cap:%'`,
    );
  const asked = yield* q.all(
    q.orm
      .select({
        itemId: question.itemId,
        identifier: workItem.linearIdentifier,
        text: sql<string>`coalesce(${closeoutRecovery.summary}, ${question.body})`,
        at: question.createdAt,
        runId: sql<string | null>`coalesce(${question.runId}, ${runAt(question.createdAt)})`,
      })
      .from(question)
      .innerJoin(workItem, eq(workItem.id, question.itemId))
      .leftJoin(closeoutRecovery, eq(closeoutRecovery.questionId, question.id))
      .where(
        and(
          gte(question.createdAt, since),
          inArray(question.kind, ERROR_QUESTION_KINDS),
          sql`(coalesce(${question.reason}, '') not in ('budget_spent', 'rule_approval') or ${closeoutRecovery.summary} like 'Agent preparation failed%')`,
        ),
      ),
  );
  const failed = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        identifier: workItem.linearIdentifier,
        text: sql<string>`regexp_replace(case when ${line} <> '' and right(${body}, length(${line}) + 2) = chr(10) || chr(10) || ${line} then left(${body}, length(${body}) - length(${line}) - 2) else ${body} end, '^Closed: ', '')`,
        at: outbox.createdAt,
        runId: runAt(outbox.createdAt),
      })
      .from(outbox)
      .innerJoin(workItem, eq(workItem.id, sql`split_part(${outbox.idempotencyKey}, ':', 2)`))
      .leftJoin(itemPullRequest, eq(itemPullRequest.itemId, workItem.id))
      .where(
        and(
          gte(outbox.createdAt, since),
          or(
            like(outbox.idempotencyKey, "fail:%"),
            and(like(outbox.idempotencyKey, "closed:%"), exists(failedAt)),
          ),
        ),
      ),
  );
  const rows = [...asked, ...failed];
  const runIds = rows.flatMap((row) => (row.runId ? [row.runId] : []));
  const runs = yield* q.all(
    q.orm
      .select({
        runId: runProfile.runId,
        runner: runner.name,
        account: agentAccount.label,
        profile: sql<
          string | null
        >`nullif(concat_ws(' ', ${profile}->>'agent', ${profile}->>'model'), '')`,
      })
      .from(runProfile)
      .leftJoin(runnerWork, eq(runnerWork.runId, runProfile.runId))
      .leftJoin(runner, eq(runner.id, runnerWork.runnerId))
      .leftJoin(runnerCommandAccount, eq(runnerCommandAccount.commandId, runnerWork.commandId))
      .leftJoin(agentAccount, eq(agentAccount.id, runnerCommandAccount.accountId))
      .where(inArray(runProfile.runId, runIds)),
  );
  const traits = new Map(runs.map(({ runId, ...found }) => [runId, found]));
  return rows.map(({ runId, ...row }) => ({
    ...row,
    at: Number(row.at),
    ...(traits.get(runId ?? "") ?? NO_RUN),
  }));
}
