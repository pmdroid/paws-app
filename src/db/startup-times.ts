import { and, asc, eq, gte, inArray, isNotNull, lt, min } from "drizzle-orm";
import { type Q, type Steps } from "./db";

export type StartupVmRow = {
  id: string;
  itemId: string;
  provider: string;
  state: string;
  createdAt: number;
  stateAt: number;
  deletedAt: number | null;
  failure: string | null;
  providerVmAt: number | null;
  imageFallback: boolean | null;
  packagesAt: number | null;
  tokenMintedAt: number | null;
  enrolledAt: number | null;
  reusedAt: number | null;
  awakeAt: number[];
};

export type StartupHistory = {
  items: {
    id: string;
    identifier: string;
    sessionKey: string | null;
    state: string;
    createdAt: number;
  }[];
  received: { sessionId: string; at: number }[];
  acknowledged: { sessionId: string; at: number }[];
  events: { itemId: string; at: number; event: string }[];
  vms: StartupVmRow[];
  runs: { id: string; itemId: string; createdAt: number }[];
  commands: { runId: string; at: number }[];
  firstEvents: { runId: string; at: number }[];
};

const REUSED_ACTION = "issue_vm_reused";
const STARTUP_EVENTS = ["dispatched", "cancel", "start_timed_out", "run_failed"];

type Found = { key: string | null; at: number | string | null };

function present(rows: Found[]): { key: string; at: number }[] {
  return rows.flatMap(({ key, at }) =>
    key !== null && at !== null ? [{ key, at: Number(at) }] : [],
  );
}

export function* startupHistorySteps(
  q: Q,
  window: { from: number; to: number },
): Steps<StartupHistory> {
  const t = q.t;
  const w = t.workItem;
  const items = yield* q.all(
    q.orm
      .select({
        id: w.id,
        identifier: w.linearIdentifier,
        sessionKey: w.sessionKey,
        state: w.state,
        createdAt: w.createdAt,
      })
      .from(w)
      .where(and(gte(w.createdAt, window.from), lt(w.createdAt, window.to)))
      .orderBy(asc(w.createdAt), asc(w.id)),
  );
  const history: StartupHistory = {
    items,
    received: [],
    acknowledged: [],
    events: [],
    vms: [],
    runs: [],
    commands: [],
    firstEvents: [],
  };
  if (items.length === 0) return history;
  const ids = items.map((item) => item.id);
  const sessions = [
    ...new Set(items.flatMap((item) => (item.sessionKey ? [item.sessionKey] : []))),
  ];
  if (sessions.length > 0) {
    const inbox = t.inboxEvent;
    history.received = present(
      yield* q.all(
        q.orm
          .select({ key: inbox.sessionId, at: min(inbox.receivedAt) })
          .from(inbox)
          .where(and(inArray(inbox.sessionId, sessions), eq(inbox.action, "created")))
          .groupBy(inbox.sessionId),
      ),
    ).map(({ key, at }) => ({ sessionId: key, at }));
    const o = t.outbox;
    history.acknowledged = present(
      yield* q.all(
        q.orm
          .select({ key: o.orderingKey, at: min(o.sentAt) })
          .from(o)
          .where(and(eq(o.target, "linear"), inArray(o.orderingKey, sessions), isNotNull(o.sentAt)))
          .groupBy(o.orderingKey),
      ),
    ).map(({ key, at }) => ({ sessionId: key, at }));
  }
  const e = t.workItemEvent;
  history.events = yield* q.all(
    q.orm
      .select({ itemId: e.itemId, at: e.at, event: e.event })
      .from(e)
      .where(and(inArray(e.itemId, ids), inArray(e.event, STARTUP_EVENTS)))
      .orderBy(asc(e.itemId), asc(e.version)),
  );
  const v = t.issueVm;
  const vms = yield* q.all(
    q.orm
      .select({
        id: v.id,
        itemId: v.itemId,
        provider: v.provider,
        state: v.state,
        createdAt: v.createdAt,
        stateAt: v.stateAt,
        deletedAt: v.deletedAt,
        failure: v.failure,
        providerVmAt: v.providerVmAt,
        imageFallback: v.imageFallback,
        packagesAt: v.packagesAt,
        tokenMintedAt: v.tokenMintedAt,
      })
      .from(v)
      .where(inArray(v.itemId, ids))
      .orderBy(asc(v.createdAt), asc(v.id)),
  );
  if (vms.length > 0) {
    const vmIds = vms.map((vm) => vm.id);
    const audit = t.workspaceAccessAudit;
    const reused = present(
      yield* q.all(
        q.orm
          .select({ key: audit.subject, at: min(audit.createdAt) })
          .from(audit)
          .where(
            and(
              eq(audit.action, REUSED_ACTION),
              inArray(
                audit.subject,
                vms.map((vm) => `${vm.id}:${vm.itemId}`),
              ),
            ),
          )
          .groupBy(audit.subject),
      ),
    );
    const enrollment = t.runnerEnrollment;
    const enrolled = present(
      yield* q.all(
        q.orm
          .select({ key: enrollment.issueVmId, at: min(enrollment.usedAt) })
          .from(enrollment)
          .where(and(inArray(enrollment.issueVmId, vmIds), isNotNull(enrollment.usedAt)))
          .groupBy(enrollment.issueVmId),
      ),
    );
    const a = t.issueVmAwake;
    const awake = yield* q.all(
      q.orm
        .select({ issueVmId: a.issueVmId, at: a.startedAt })
        .from(a)
        .where(inArray(a.issueVmId, vmIds))
        .orderBy(asc(a.startedAt)),
    );
    history.vms = vms.map((vm) => ({
      ...vm,
      enrolledAt: enrolled.find((row) => row.key === vm.id)?.at ?? null,
      reusedAt: reused.find((row) => row.key === `${vm.id}:${vm.itemId}`)?.at ?? null,
      awakeAt: awake.filter((row) => row.issueVmId === vm.id).map((row) => row.at),
    }));
  }
  history.runs = yield* q.all(
    q.orm
      .select({ id: t.run.id, itemId: t.run.itemId, createdAt: t.run.createdAt })
      .from(t.run)
      .where(inArray(t.run.itemId, ids))
      .orderBy(asc(t.run.createdAt), asc(t.run.id)),
  );
  const runIds = history.runs.map((run) => run.id);
  if (runIds.length === 0) return history;
  const c = t.runnerCommand;
  history.commands = present(
    yield* q.all(
      q.orm
        .select({ key: c.runId, at: min(c.acknowledgedAt) })
        .from(c)
        .where(and(inArray(c.runId, runIds), eq(c.kind, "run")))
        .groupBy(c.runId),
    ),
  ).map(({ key, at }) => ({ runId: key, at }));
  const r = t.runnerEvent;
  history.firstEvents = present(
    yield* q.all(
      q.orm
        .select({ key: r.runId, at: min(r.receivedAt) })
        .from(r)
        .where(inArray(r.runId, runIds))
        .groupBy(r.runId),
    ),
  ).map(({ key, at }) => ({ runId: key, at }));
  return history;
}
