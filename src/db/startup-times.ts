import { and, asc, eq, gte, inArray, isNotNull, lt, lte, max, min } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type StartupVmRow = {
  provider: string;
  state: string;
  createdAt: number;
  failure: string | null;
  providerVmAt: number | null;
  imageFallback: boolean | null;
  packagesAt: number | null;
  tokenMintedAt: number | null;
  enrolledAt: number | null;
  reusedAt: number | null;
  awakeAt: number[];
};

export type StartupItemRow = {
  state: string;
  createdAt: number;
  receivedAt: number | null;
  acknowledgedAt: number | null;
  events: { at: number; event: string }[];
  vms: StartupVmRow[];
  runs: { createdAt: number; commandAt: number | null; firstEventAt: number | null }[];
};

const STARTUP_EVENTS = ["dispatched", "cancel", "start_timed_out", "run_failed"];

const latest = <K>(rows: { key: K; at: number | string | null }[]) =>
  new Map(rows.flatMap(({ key, at }) => (at === null ? [] : [[key, Number(at)] as const])));

export function* startupItemsSteps(
  q: Q,
  window: { from: number; to: number; repository?: { owner: string; repo: string } },
): Steps<StartupItemRow[]> {
  const { workItem: w, workItemRepository: r, inboxEvent: inbox, outbox: o, issueVm: v } = q.t;
  const repository = window.repository;
  const inWindow = and(
    gte(w.createdAt, window.from),
    lt(w.createdAt, window.to),
    ...(repository
      ? [
          inArray(
            w.id,
            q.orm
              .select({ id: r.itemId })
              .from(r)
              .where(and(eq(r.owner, repository.owner), eq(r.repo, repository.repo))),
          ),
        ]
      : []),
  );
  const itemIds = q.orm.select({ id: w.id }).from(w).where(inWindow);
  const items = yield* q.all(
    q.orm
      .select({ id: w.id, state: w.state, createdAt: w.createdAt })
      .from(w)
      .where(inWindow)
      .orderBy(asc(w.createdAt), asc(w.id)),
  );
  if (items.length === 0) return [];
  const receipt = q.orm
    .select({ itemId: w.id, sessionKey: w.sessionKey, at: max(inbox.receivedAt).as("received_at") })
    .from(w)
    .innerJoin(
      inbox,
      and(
        eq(inbox.sessionId, w.sessionKey),
        eq(inbox.action, "created"),
        lte(inbox.receivedAt, w.createdAt),
      ),
    )
    .where(inWindow)
    .groupBy(w.id, w.sessionKey)
    .as("receipt");
  const received = latest(
    yield* q.all(q.orm.select({ key: receipt.itemId, at: receipt.at }).from(receipt)),
  );
  const acknowledged = latest(
    yield* q.all(
      q.orm
        .select({ key: receipt.itemId, at: min(o.sentAt) })
        .from(receipt)
        .innerJoin(
          o,
          and(
            eq(o.target, "linear"),
            eq(o.orderingKey, receipt.sessionKey),
            gte(o.createdAt, receipt.at),
            isNotNull(o.sentAt),
          ),
        )
        .groupBy(receipt.itemId),
    ),
  );
  const e = q.t.workItemEvent;
  const events = yield* q.all(
    q.orm
      .select({ itemId: e.itemId, at: e.at, event: e.event })
      .from(e)
      .where(and(inArray(e.itemId, itemIds), inArray(e.event, STARTUP_EVENTS)))
      .orderBy(asc(e.version)),
  );
  const vms = yield* q.all(
    q.orm
      .select({
        id: v.id,
        itemId: v.itemId,
        provider: v.provider,
        state: v.state,
        createdAt: v.createdAt,
        failure: v.failure,
        providerVmAt: v.providerVmAt,
        imageFallback: v.imageFallback,
        packagesAt: v.packagesAt,
        tokenMintedAt: v.tokenMintedAt,
      })
      .from(v)
      .where(inArray(v.itemId, itemIds)),
  );
  const vmIds = q.orm.select({ id: v.id }).from(v).where(inArray(v.itemId, itemIds));
  const audit = q.t.workspaceAccessAudit;
  const reused = latest(
    yield* q.all(
      q.orm
        .select({ key: audit.subject, at: min(audit.createdAt) })
        .from(audit)
        .where(and(eq(audit.action, "issue_vm_reused"), gte(audit.createdAt, window.from)))
        .groupBy(audit.subject),
    ),
  );
  const n = q.t.runnerEnrollment;
  const enrolled = latest(
    yield* q.all(
      q.orm
        .select({ key: n.issueVmId, at: min(n.usedAt) })
        .from(n)
        .where(inArray(n.issueVmId, vmIds))
        .groupBy(n.issueVmId),
    ),
  );
  const a = q.t.issueVmAwake;
  const awake = yield* q.all(
    q.orm
      .select({ issueVmId: a.issueVmId, at: a.startedAt })
      .from(a)
      .where(inArray(a.issueVmId, vmIds))
      .orderBy(asc(a.startedAt)),
  );
  const runs = yield* q.all(
    q.orm
      .select({ id: q.t.run.id, itemId: q.t.run.itemId, createdAt: q.t.run.createdAt })
      .from(q.t.run)
      .where(inArray(q.t.run.itemId, itemIds)),
  );
  const runIds = q.orm
    .select({ id: q.t.run.id })
    .from(q.t.run)
    .where(inArray(q.t.run.itemId, itemIds));
  const c = q.t.runnerCommand;
  const commands = latest(
    yield* q.all(
      q.orm
        .select({ key: c.runId, at: min(c.acknowledgedAt) })
        .from(c)
        .where(and(inArray(c.runId, runIds), eq(c.kind, "run")))
        .groupBy(c.runId),
    ),
  );
  const re = q.t.runnerEvent;
  const firstEvents = latest(
    yield* q.all(
      q.orm
        .select({ key: re.runId, at: min(re.receivedAt) })
        .from(re)
        .where(inArray(re.runId, runIds))
        .groupBy(re.runId),
    ),
  );
  return items.map((item) => ({
    state: item.state,
    createdAt: item.createdAt,
    receivedAt: received.get(item.id) ?? null,
    acknowledgedAt: acknowledged.get(item.id) ?? null,
    events: events.filter((event) => event.itemId === item.id),
    vms: vms
      .filter((vm) => vm.itemId === item.id)
      .map(({ id, itemId, ...vm }) => ({
        ...vm,
        enrolledAt: enrolled.get(id) ?? null,
        reusedAt: reused.get(`${id}:${itemId}`) ?? null,
        awakeAt: awake.filter((row) => row.issueVmId === id).map((row) => row.at),
      })),
    runs: runs
      .filter((run) => run.itemId === item.id)
      .map((run) => ({
        createdAt: run.createdAt,
        commandAt: commands.get(run.id) ?? null,
        firstEventAt: firstEvents.get(run.id) ?? null,
      })),
  }));
}
