import { readSettingSteps } from "./settings";
import {
  isSessionActivityKind,
  linearQuestionMirrorSteps,
  recordSessionActivitySteps,
} from "./session-activity";
import { journalCaught, journalItemId } from "../journal";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  ilike,
  inArray,
  isNull,
  like,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_CAP_MS,
  DEFAULT_LEASE_MS,
  errorSummary,
  JOB_KIND,
  retryBackoffMs,
  TERMINAL_WORK_ITEM_STATES,
} from "../core";
import { afterCommit, type Db, type Q, type Steps } from "./db";
import { jsonField } from "./json-text";
import { emitJobReady, enqueueJobOnceSteps } from "./jobs";
import { journal } from "./journal";
import { openQuestionFilter, sentOpenElicitation } from "./question-handoffs";
import type * as pgSchema from "./schema-pg";

const OUTBOX_TARGETS = ["linear", "github", "webhook"] as const;
export type OutboxTarget = (typeof OUTBOX_TARGETS)[number];

const OUTBOX_STATUSES = ["pending", "sent", "dead", "dropped"] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export const LINEAR_INTAKE_RETRY_MS = [
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
] as const;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;

const LINEAR_OUTBOX_NOT_BEFORE = "linear_outbox_not_before";
const WAITING_FOR_ANSWER = "Waiting for a Linear question to close.";
export const LINEAR_PROGRESS_INTERVAL_MS = 30_000;

export class OutboxFinalDisposition extends Error {
  constructor(
    readonly status: "dead" | "dropped",
    message: string,
  ) {
    super(message);
  }
}

export class OutboxQuestionHold extends Error {
  constructor(readonly drop: boolean) {
    super(WAITING_FOR_ANSWER);
  }
}

function jsonText(payload: string, key: string): string {
  return `(${payload}->>'${key}')`;
}

/** A field of a JSON payload is `true` or `1`. */
function jsonOne(payload: string, key: string): string {
  return `COALESCE((${payload}->'${key}') IN ('true'::jsonb, '1'::jsonb), false)`;
}

const PROGRESS_SQL = (row: string) =>
  `(${row}.target='linear' AND ${row}.delivery_kind='progress'
    AND ${row}.op = 'activity'
    AND COALESCE(${jsonText(`${row}.payload`, "kind")},'') IN ('thought','action'))`;

export type OutboxDelivery = "ordered" | "progress" | "critical" | "terminal" | "stop" | "status";

export type NewOutbox = {
  deduplicateThought?: boolean;
  delivery?: OutboxDelivery;
  generation?: number;
  target: OutboxTarget;
  op: string;
  idempotencyKey: string;
  payload?: unknown;
  orderingKey?: string;
  priority?: number;
  notBefore?: number;
  maxAttempts?: number;
  now?: number;
};

export type OutboxRow = {
  delivery?: OutboxDelivery;
  generation?: number;
  id: number;
  target: OutboxTarget;
  op: string;
  orderingKey: string | null;
  idempotencyKey: string;
  payload: unknown;
  priority: number;
  notBefore: number;
  attempts: number;
  maxAttempts: number;
  status: OutboxStatus;
  createdAt: number;
  sentAt: number | null;
  lockedBy: string | null;
  lockedUntil: number | null;
  error: string | null;
};

type OutboxClaimOptions = {
  blockedKeys?: readonly string[];
  progressIntervalMs?: number;
  workerId?: string;
  leaseMs?: number;
  now?: number;
  limit?: number;
};

const outboxReadyListeners = new Set<(at: number) => void>();

export function onOutboxReady(listener: (at: number) => void): () => void {
  outboxReadyListeners.add(listener);
  return () => {
    outboxReadyListeners.delete(listener);
  };
}

function outboxReadyAt(q: Q, ...times: number[]): void {
  afterCommit(q, () => {
    for (const listener of outboxReadyListeners) for (const at of times) listener(at);
  });
}

/**
 * Insert in the same transaction as the transition that caused the effect.
 * A duplicate idempotency key throws; wake notes use {@link enqueueOutboxOnce}.
 */
export async function enqueueOutbox(store: Db, row: NewOutbox): Promise<number> {
  return store.transaction((q) => enqueueOutboxSteps(q, row));
}

export function* enqueueOutboxSteps(q: Q, row: NewOutbox) {
  const inserted = yield* insertOutboxSteps(q, row);
  if (inserted === null) {
    throw new Error("enqueueOutbox did not return an id");
  }
  return inserted;
}

/** Store the row once. A repeat of the same idempotency key returns the original id. */
export async function enqueueOutboxOnce(store: Db, row: NewOutbox): Promise<number> {
  return store.transaction((q) => enqueueOutboxOnceSteps(q, row));
}

export function* enqueueOutboxOnceSteps(q: Q, row: NewOutbox) {
  const inserted = yield* insertOutboxSteps(q, row, true);
  if (inserted !== null) return inserted;
  const { outbox } = q.t;
  const existing = yield* q.one(
    q.orm
      .select({ id: outbox.id })
      .from(outbox)
      .where(eq(outbox.idempotencyKey, row.idempotencyKey)),
  );
  if (existing === undefined) {
    throw new Error("enqueueOutboxOnce did not store a row");
  }
  return existing.id;
}

export function* lastOutboxSequenceSteps(q: Q, prefix: string) {
  const { outbox } = q.t;
  // Byte order on both: Postgres compares text by the database collation unless told otherwise.
  const key = sql`${outbox.idempotencyKey}${sql.raw(' COLLATE "C"')}`;
  const rows = yield* q.all(
    q.orm
      .select({ key: outbox.idempotencyKey })
      .from(outbox)
      .where(sql`${key} > ${prefix} AND ${key} < ${`${prefix}\u{10ffff}`}`),
  );
  return rows.reduce((last, row) => {
    const suffix = row.key.slice(prefix.length);
    return /^\d+$/.test(suffix) ? Math.max(last, Number(suffix)) : last;
  }, 0);
}

export function* replaceUnsentOutboxPayloadSteps(q: Q, idempotencyKey: string, payload: unknown) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ payload })
      .where(
        and(
          eq(outbox.idempotencyKey, idempotencyKey),
          eq(outbox.status, "pending"),
          eq(outbox.attempts, 0),
          isNull(outbox.lockedBy),
        ),
      ),
  );
}

export function* linearOutboxRetryAfterSteps(q: Q, now: number) {
  return Math.max(0, Number(yield* readSettingSteps(q, LINEAR_OUTBOX_NOT_BEFORE)) - now);
}

export function* getOutboxSteps(q: Q, id: number) {
  const { outbox } = q.t;
  const row = yield* q.one(q.orm.select().from(outbox).where(eq(outbox.id, id)));
  return row === undefined ? null : mapOutbox(row);
}

export async function listOutbox(store: Db, orderingKey?: string): Promise<OutboxRow[]> {
  return store.run((q) => listOutboxSteps(q, orderingKey));
}

export function* listOutboxSteps(q: Q, orderingKey?: string) {
  const { outbox } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(orderingKey === undefined ? undefined : eq(outbox.orderingKey, orderingKey))
      .orderBy(asc(outbox.id)),
  );
  return rows.map((row) => mapOutbox(row));
}

export function* listOutboxForKeysSteps(q: Q, orderingKeys: readonly string[]) {
  if (orderingKeys.length === 0) return [];
  const { outbox } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(inArray(outbox.orderingKey, [...orderingKeys]))
      .orderBy(asc(outbox.id)),
  );
  return rows.map((row) => mapOutbox(row));
}

export type DashboardOutboxScope = {
  itemIds: readonly string[];
  runIds: readonly string[];
  sessionKeys: readonly string[];
  orderingKeys?: readonly string[];
};

export function* listDashboardOutboxSteps(q: Q, scope: DashboardOutboxScope) {
  const { outbox } = q.t;
  if (scope.orderingKeys?.length === 0) return [];
  const owners = [...new Set([...scope.itemIds, ...scope.runIds])];
  const sessions = [...new Set(scope.sessionKeys)];
  if (owners.length === 0 && sessions.length === 0) return [];
  const first = sql`split_part(${outbox.idempotencyKey}, ':', 1)`;
  const second = sql`split_part(${outbox.idempotencyKey}, ':', 2)`;
  const owner = sql`(CASE WHEN ${first} IN ('cap', 'fail') THEN ${second} ELSE ${first} END)`;
  const activity = inArray(outbox.op, ["activity", "elicitation"]);
  const items = [...new Set(scope.itemIds)];
  const matches = or(
    owners.length === 0 ? undefined : and(activity, inArray(owner, owners)),
    sessions.length === 0 ? undefined : and(activity, inArray(outbox.orderingKey, sessions)),
    items.length === 0 ? undefined : and(inArray(first, items), eq(second, "pr")),
  );
  const rows = yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(
        scope.orderingKeys === undefined
          ? matches
          : and(inArray(outbox.orderingKey, [...scope.orderingKeys]), matches),
      )
      .orderBy(asc(outbox.id)),
  );
  return rows.map((row) => mapOutbox(row));
}

/**
 * Claim the ready head of each ordering key. A dead or in-flight head blocks
 * only that key. Rows with a null ordering key are independent.
 * Status stays `pending` while the lease is held; 001 has no inflight status.
 */
export async function claimOutboxHeads(
  store: Db,
  options: OutboxClaimOptions = {},
): Promise<OutboxRow[]> {
  return store.transaction((q) => claimOutboxHeadsSteps(q, options));
}

export function* claimOutboxHeadsSteps(q: Q, options: OutboxClaimOptions) {
  const now = options.now ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const workerId = options.workerId ?? "outbox";
  const limit = options.limit ?? 32;
  const intervalMs = options.progressIntervalMs ?? 0;
  const blockedKeys = options.blockedKeys ?? [];
  const progress = (row: string) => sql.raw(PROGRESS_SQL(row));
  const waitingForAnswer = exists(sentOpenElicitation(q, sql`o.ordering_key`));
  const throttled =
    intervalMs > 0
      ? sql`AND NOT (${progress("o")} AND EXISTS (
           SELECT 1 FROM outbox s WHERE s.target=o.target AND s.ordering_key=o.ordering_key
             AND s.delivery_generation=o.delivery_generation AND ${progress("s")}
             AND s.status='sent' AND s.sent_at>${now - intervalMs}
         ) AND NOT EXISTS (
           SELECT 1 FROM outbox n WHERE n.target=o.target AND n.ordering_key=o.ordering_key
             AND n.delivery_generation=o.delivery_generation AND n.id>o.id
             AND n.status='pending' AND n.priority<=5 AND NOT ${progress("n")}
         ) AND NOT ${waitingForAnswer})`
      : sql``;
  const blocked =
    blockedKeys.length > 0
      ? sql`AND NOT (o.ordering_key IS NOT NULL AND o.target || ':' || o.ordering_key IN (${sql.join(
          blockedKeys.map((key) => sql`${key}`),
          sql`, `,
        )}))`
      : sql``;
  const heads = sql`WITH ranked AS (
       SELECT o.id, ROW_NUMBER() OVER (
         PARTITION BY o.target, COALESCE('key:' || o.ordering_key, 'row:' || o.id)
         ORDER BY CASE WHEN o.target='linear' AND (
           o.delivery_kind IN ('terminal','status') OR o.op='elicitation'
         ) THEN 5 ELSE o.priority END, o.id
       ) AS position
       FROM outbox o
       LEFT JOIN outbox_session_fence f ON f.target = o.target AND f.ordering_key = o.ordering_key
       WHERE o.status NOT IN ('sent', 'dropped')
         AND o.target IN (${sql.join(
           OUTBOX_TARGETS.map((target) => sql`${target}`),
           sql`, `,
         )})
         AND o.delivery_generation = COALESCE(f.generation, 0)
         AND (COALESCE(f.stopped, 0) = 0 OR o.delivery_kind = 'stop')
         AND NOT CASE WHEN o.error = ${WAITING_FOR_ANSWER} THEN ${waitingForAnswer} ELSE false END
         AND (o.status != 'dead' OR o.delivery_kind != 'ordered' OR NOT EXISTS (
           SELECT 1 FROM outbox terminal WHERE terminal.target = o.target
             AND terminal.ordering_key = o.ordering_key
             AND terminal.delivery_generation = o.delivery_generation
             AND terminal.delivery_kind IN ('terminal', 'stop')
             AND terminal.status IN ('pending', 'sent') AND terminal.priority <= o.priority
         ))
         ${throttled}
     ), eligible AS (
       SELECT o.*
       FROM ranked r JOIN outbox o ON r.id=o.id
       WHERE r.position=1 AND o.status='pending' AND o.not_before<=${now}
         AND (o.locked_until IS NULL OR o.locked_until<=${now})
         AND (o.target<>'linear' OR NOT EXISTS(
           SELECT 1 FROM setting WHERE key=${LINEAR_OUTBOX_NOT_BEFORE} AND value::bigint>${now}
         ))
         ${blocked}
         AND NOT EXISTS (
           SELECT 1 FROM outbox busy WHERE busy.target=o.target
             AND busy.ordering_key=o.ordering_key AND busy.locked_until>${now}
         )
     )
     SELECT o.id FROM eligible o ORDER BY o.priority, o.id LIMIT ${limit}`;
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${"outbox-claim"}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
  const rows = yield* q.all(
    q.orm
      .update(outbox)
      .set({
        lockedBy: workerId,
        lockedUntil: now + leaseMs,
        attempts: sql`${outbox.attempts} + 1`,
      })
      .where(
        sql`${outbox.id} IN (${heads}) AND outbox.status='pending'
          AND (outbox.locked_until IS NULL OR outbox.locked_until<=${now})
          AND NOT EXISTS (
            SELECT 1 FROM outbox busy WHERE busy.target=outbox.target
              AND busy.ordering_key=outbox.ordering_key AND busy.locked_until>${now}
          )`,
      )
      .returning(),
  );
  return rows.sort((a, b) => a.priority - b.priority || a.id - b.id).map((row) => mapOutbox(row));
}

export async function isOutboxCurrent(store: Db, row: OutboxRow): Promise<boolean> {
  return store.run((q) => isOutboxCurrentSteps(q, row));
}

export function* isOutboxCurrentSteps(q: Q, row: OutboxRow) {
  return (yield* currentOutboxIdsSteps(q, [row])).has(row.id);
}

/** The ids of the claimed rows that are still current, read in one statement. */
export function* currentOutboxIdsSteps(q: Q, rows: readonly OutboxRow[]) {
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return new Set<number>();
  const { outbox, outboxSessionFence: fence } = q.t;
  const found = yield* q.all(
    q.orm
      .select({
        id: outbox.id,
        status: outbox.status,
        attempts: outbox.attempts,
        lockedBy: outbox.lockedBy,
        orderingKey: outbox.orderingKey,
        generation: outbox.deliveryGeneration,
        delivery: outbox.deliveryKind,
        fenceGeneration: fence.generation,
        stopped: fence.stopped,
      })
      .from(outbox)
      .leftJoin(
        fence,
        and(eq(fence.target, outbox.target), eq(fence.orderingKey, outbox.orderingKey)),
      )
      .where(inArray(outbox.id, ids)),
  );
  const claimed = new Map(rows.map((row) => [row.id, row]));
  const current = found.filter((now) => {
    const row = claimed.get(now.id);
    if (
      row === undefined ||
      now.status !== "pending" ||
      now.attempts !== row.attempts ||
      now.lockedBy !== row.lockedBy
    )
      return false;
    if (now.orderingKey === null) return true;
    return (
      now.generation === (now.fenceGeneration ?? 0) &&
      (now.stopped !== 1 || now.delivery === "stop")
    );
  });
  return new Set(current.map((now) => now.id));
}

export async function advanceOutboxSession(
  store: Db,
  target: OutboxTarget,
  orderingKey: string,
  options: { stop?: boolean; now?: number } = {},
): Promise<number> {
  return store.transaction((q) => advanceOutboxSessionSteps(q, target, orderingKey, options));
}

export function* advanceOutboxSessionSteps(
  q: Q,
  target: OutboxTarget,
  orderingKey: string,
  options: { stop?: boolean; now?: number },
) {
  const { outbox, outboxSessionFence: fence } = q.t;
  const now = options.now ?? Date.now();
  yield* lockFenceSteps(q, target, orderingKey);
  const generation = (yield* getFenceSteps(q, target, orderingKey)).generation + 1;
  const stopped = options.stop ? 1 : 0;
  yield* q.exec(
    q.orm
      .insert(fence)
      .values({ target, orderingKey, generation, stopped, updatedAt: now })
      .onConflictDoUpdate({
        target: [fence.target, fence.orderingKey],
        set: { generation, stopped, updatedAt: now },
      }),
  );
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({
        status: "dropped",
        error: options.stop
          ? "Fenced by Stop; payload retained for reconciliation."
          : "Superseded by an accepted newer session generation.",
      })
      .where(
        and(
          eq(outbox.target, target),
          eq(outbox.orderingKey, orderingKey),
          inArray(outbox.status, ["pending", "dead"]),
        ),
      ),
  );
  return generation;
}

export async function stopOutboxSession(
  store: Db,
  target: OutboxTarget,
  orderingKey: string,
  now = Date.now(),
): Promise<number> {
  return store.transaction((q) => stopOutboxSessionSteps(q, target, orderingKey, now));
}

export function* stopOutboxSessionSteps(
  q: Q,
  target: OutboxTarget,
  orderingKey: string,
  now: number,
) {
  yield* lockFenceSteps(q, target, orderingKey);
  const fence = yield* getFenceSteps(q, target, orderingKey);
  return fence.stopped
    ? fence.generation
    : yield* advanceOutboxSessionSteps(q, target, orderingKey, { stop: true, now });
}

/** `locked_by = ?` as the raw SQL wrote it: a null lease holder matches no row. */
function heldBy(q: Q, lockedBy: string | null) {
  return sql`${q.t.outbox.lockedBy} = ${lockedBy}`;
}

export async function completeOutbox(
  store: Db,
  row: OutboxRow,
  now = Date.now(),
): Promise<boolean> {
  return store.transaction((q) => completeOutboxSteps(q, row, now));
}

export function* completeOutboxSteps(q: Q, row: OutboxRow, now: number) {
  const { outbox } = q.t;
  const result = yield* q.one(
    q.orm
      .update(outbox)
      .set({
        status: sql`CASE WHEN ${outbox.status} = 'pending' THEN 'sent' ELSE ${outbox.status} END`,
        sentAt: now,
        lockedBy: null,
        lockedUntil: null,
        error: sql`CASE WHEN ${outbox.status} = 'dropped' THEN 'Superseded delivery completed; external effect may have occurred.' ELSE NULL END`,
      })
      .where(
        and(
          eq(outbox.id, row.id),
          inArray(outbox.status, ["pending", "dropped"]),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      )
      .returning({ status: outbox.status }),
  );
  if (result?.status !== "sent") return false;
  if (row.orderingKey !== null)
    yield* q.exec(
      q.orm
        .update(outbox)
        .set({ status: "sent", sentAt: now, error: `Delivered with outbox ${row.id}.` })
        .where(
          and(
            eq(outbox.target, row.target),
            eq(outbox.orderingKey, row.orderingKey),
            eq(outbox.status, "dropped"),
            eq(outbox.error, `Sending with outbox ${row.id}.`),
          ),
        ),
    );
  return true;
}

export async function releaseOutboxLease(store: Db, row: OutboxRow): Promise<void> {
  await store.run((q) => releaseOutboxLeaseSteps(q, row));
}

export function* releaseOutboxLeaseSteps(q: Q, row: OutboxRow) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ lockedBy: null, lockedUntil: null })
      .where(
        and(
          eq(outbox.id, row.id),
          eq(outbox.status, "dropped"),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      ),
  );
}

export function* renewOutboxLeaseSteps(q: Q, row: OutboxRow, until: number) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ lockedUntil: until })
      .where(
        and(
          eq(outbox.id, row.id),
          inArray(outbox.status, ["pending", "dropped"]),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      ),
  );
}

type RetryOptions = { now?: number; baseMs?: number; capMs?: number };

export async function retryOutbox(
  store: Db,
  row: OutboxRow,
  error: unknown,
  options: RetryOptions = {},
): Promise<void> {
  const { reasked } = await store.transaction((q) => retryOutboxSteps(q, row, error, options));
  if (reasked) emitJobReady(store);
}

export function* retryOutboxSteps(
  q: Q,
  row: OutboxRow,
  error: unknown,
  options: RetryOptions = {},
): Steps<{ reasked: boolean }> {
  const { outbox, setting } = q.t;
  const now = options.now ?? Date.now();
  if (error instanceof OutboxQuestionHold) {
    const held = yield* q.one(
      q.orm
        .update(outbox)
        .set({
          status: error.drop ? "dropped" : "pending",
          attempts: row.attempts - 1,
          notBefore: now,
          lockedBy: null,
          lockedUntil: null,
          error: error.message,
          payload: sql`${outbox.payload} - 'session'`,
        })
        .where(
          and(
            eq(outbox.id, row.id),
            eq(outbox.status, "pending"),
            heldBy(q, row.lockedBy),
            eq(outbox.attempts, row.attempts),
          ),
        )
        .returning({ id: outbox.id }),
    );
    if (held) {
      yield* q.exec(
        q.orm
          .update(outbox)
          .set({ status: "pending", error: null })
          .where(
            and(
              eq(outbox.orderingKey, row.orderingKey ?? ""),
              eq(outbox.status, "dropped"),
              eq(outbox.error, `Sending with outbox ${row.id}.`),
            ),
          ),
      );
      outboxReadyAt(q, now);
    }
    return { reasked: false };
  }
  if (error instanceof OutboxFinalDisposition) {
    yield* q.exec(
      q.orm
        .update(outbox)
        .set({
          status: error.status,
          lockedBy: null,
          lockedUntil: null,
          error: error.message,
        })
        .where(
          and(
            eq(outbox.id, row.id),
            eq(outbox.status, "pending"),
            heldBy(q, row.lockedBy),
            eq(outbox.attempts, row.attempts),
          ),
        ),
    );
    return { reasked: false };
  }
  const retryAfter =
    row.target === "linear" && error instanceof Error && error.name === "LinearRateLimitError"
      ? (error as Error & { retryAfterMs?: number }).retryAfterMs
      : undefined;
  const rateLimited =
    typeof retryAfter === "number" &&
    Number.isSafeInteger(retryAfter) &&
    retryAfter >= 0 &&
    Number.isSafeInteger(now + retryAfter);
  const acknowledgement =
    row.target === "linear" &&
    row.op === "activity" &&
    (row.payload as { webhookAcknowledgement?: boolean } | null)?.webhookAcknowledgement === true;
  let delay = rateLimited
    ? retryAfter
    : retryBackoffMs(
        row.attempts,
        options.baseMs ?? DEFAULT_BACKOFF_BASE_MS,
        options.capMs ?? DEFAULT_BACKOFF_CAP_MS,
      );
  if (acknowledgement && !rateLimited)
    delay = LINEAR_INTAKE_RETRY_MS[Math.min(row.attempts, LINEAR_INTAKE_RETRY_MS.length) - 1]!;
  const keepPending = rateLimited || acknowledgement;
  if (rateLimited && row.target === "linear") {
    yield* q.exec(
      q.orm
        .insert(setting)
        .values({ key: LINEAR_OUTBOX_NOT_BEFORE, value: String(now + delay), updatedAt: now })
        .onConflictDoUpdate({
          target: setting.key,
          set: {
            value: sql`GREATEST(${setting.value}::bigint, excluded.value::bigint)::text`,
            updatedAt: now,
          },
        }),
    );
  }
  const message = errorSummary(error);
  const updated = yield* q.one(
    q.orm
      .update(outbox)
      .set({
        status: keepPending
          ? "pending"
          : sql`CASE WHEN ${outbox.attempts} >= ${outbox.maxAttempts} THEN 'dead' ELSE 'pending' END`,
        ...(keepPending ? { maxAttempts: sql`${outbox.maxAttempts} + 1` } : {}),
        notBefore: keepPending
          ? now + delay
          : sql`CASE WHEN ${outbox.attempts} < ${outbox.maxAttempts} THEN ${now + delay} ELSE ${outbox.notBefore} END`,
        lockedBy: null,
        lockedUntil: null,
        error: message,
      })
      .where(
        and(
          eq(outbox.id, row.id),
          eq(outbox.status, "pending"),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      )
      .returning({ status: outbox.status }),
  );
  if (updated?.status === "pending") outboxReadyAt(q, now + delay);
  const reasked =
    updated?.status === "dead" ? yield* settleDeadOutboxSteps(q, row, message, now) : false;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({
        lockedBy: null,
        lockedUntil: null,
        error: sql`COALESCE(${outbox.error}, '') || ' Superseded delivery failed or aborted; external effect may have occurred.'`,
      })
      .where(
        and(
          eq(outbox.id, row.id),
          eq(outbox.status, "dropped"),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      ),
  );
  return { reasked };
}

type DispatchOptions = OutboxClaimOptions & {
  deliver?: (row: OutboxRow) => void;
};

/** Claim ready heads and, when `deliver` is set, mark each sent or schedule a retry. */
export async function dispatchOutbox(
  store: Db,
  options: DispatchOptions = {},
): Promise<OutboxRow[]> {
  const claimed = await claimOutboxHeads(store, options);
  const deliver = options.deliver;
  if (deliver === undefined) return claimed;
  for (const row of claimed) {
    if (!(await store.run((q) => isOutboxCurrentSteps(q, row)))) {
      await releaseOutboxLease(store, row);
      continue;
    }
    try {
      deliver(row);
      await completeOutbox(store, row, options.now);
    } catch (error) {
      journalCaught(error, "outbox.dispatchOutbox.deliver", journalItemId(row.payload));
      await retryOutbox(store, row, error, { now: options.now });
    }
  }
  return claimed;
}

/** Whether a claimed row may absorb its session's later rows: session updates, or thoughts. */
function coalescing(row: OutboxRow, options: { thoughts?: boolean }): { session: boolean } | null {
  if (row.target !== "linear" || row.orderingKey === null) return null;
  const session = row.op.startsWith("linear.session.") && mergeableSession(row);
  if (!session && !(options.thoughts && row.attempts === 1 && mergeableThought(row))) return null;
  return { session };
}

/** `coalesceOutbox` for async callers: no transaction when nothing coalesces. */
export async function coalesceOutbox(
  store: Db,
  row: OutboxRow,
  options: { now?: number; thoughts?: boolean } = {},
): Promise<OutboxRow> {
  if (coalescing(row, options) === null) return row;
  return store.transaction((q) => coalesceOutboxSteps(q, row, options));
}

export function* coalesceOutboxSteps(
  q: Q,
  row: OutboxRow,
  options: { now?: number; thoughts?: boolean } = {},
) {
  const plan = coalescing(row, options);
  if (plan === null || row.orderingKey === null) return row;
  const { session } = plan;
  const now = options.now ?? Date.now();
  const orderingKey = row.orderingKey;
  const { outbox } = q.t;
  const others = (yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, orderingKey),
          eq(outbox.deliveryGeneration, row.generation ?? 0),
          ne(outbox.id, row.id),
          eq(outbox.status, "pending"),
          unlockedAt(q, now),
        ),
      )
      .orderBy(asc(outbox.id)),
  )).map((other) => mapOutbox(other));
  const merged = session
    ? others.filter((other) => other.op.startsWith("linear.session.") && mergeableSession(other))
    : followingThoughts(row, others);
  if (merged.length === 0) return row;
  const payload = session
    ? mergeSessionPayloads([row, ...merged].sort((a, b) => a.id - b.id))
    : {
        ...(row.payload as object),
        body: [row, ...merged]
          .map((entry) => (entry.payload as { body: string }).body)
          .join("\n\n"),
      };
  const updated = yield* q.all(
    q.orm
      .update(outbox)
      .set({ payload: payload })
      .where(
        and(
          eq(outbox.id, row.id),
          eq(outbox.status, "pending"),
          heldBy(q, row.lockedBy),
          eq(outbox.attempts, row.attempts),
        ),
      )
      .returning({ id: outbox.id }),
  );
  if (updated.length !== 1) return row;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({
        status: "dropped",
        error: session ? `Sending with outbox ${row.id}.` : `Merged into outbox ${row.id}.`,
      })
      .where(
        inArray(
          outbox.id,
          merged.map((entry) => entry.id),
        ),
      ),
  );
  return { ...row, payload };
}

function unlockedAt(q: Q, now: number) {
  const { outbox } = q.t;
  return sql`(${outbox.lockedUntil} IS NULL OR ${outbox.lockedUntil} <= ${now})`;
}

export function* attachSessionUpdatesSteps(q: Q, id: number, now: number) {
  const { outbox } = q.t;
  const row = yield* getOutboxSteps(q, id);
  if (row === null || row.status !== "pending" || row.orderingKey === null) return;
  const sessions = (yield* q.all(
    q.orm
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, row.orderingKey),
          eq(outbox.deliveryGeneration, row.generation ?? 0),
          ilike(outbox.op, "linear.session.%"),
          eq(outbox.status, "pending"),
          sql`${outbox.notBefore} <= ${now}`,
          unlockedAt(q, now),
        ),
      )
      .orderBy(asc(outbox.id))
      .for("update"),
  ))
    .map((session) => mapOutbox(session))
    .filter(mergeableSession);
  if (sessions.length === 0) return;
  const merged = JSON.stringify(mergeSessionPayloads(sessions));
  const updated = yield* q.all(
    q.orm
      .update(outbox)
      .set({
        payload: sql`jsonb_set(${outbox.payload}, '{session}', ${merged}::text::jsonb)`,
      })
      .where(and(eq(outbox.id, id), eq(outbox.status, "pending"), unlockedAt(q, now)))
      .returning({ id: outbox.id }),
  );
  if (updated.length !== 1) return;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: `Sending with outbox ${id}.` })
      .where(
        inArray(
          outbox.id,
          sessions.map((session) => session.id),
        ),
      ),
  );
}

const SESSION_FIELDS = new Set([
  "agentSteps",
  "hostPlan",
  "phase",
  "restartVersion",
  "waits",
  "sessionId",
  "plan",
  "summary",
  "addedExternalUrls",
  "identifier",
  "mode",
  "itemId",
]);

function mergeableSession(row: OutboxRow): boolean {
  return Object.keys(row.payload as object).every((field) => SESSION_FIELDS.has(field));
}

function mergeSessionPayloads(rows: readonly OutboxRow[]): Record<string, unknown> {
  const urls = new Map<string, unknown>();
  let payload: Record<string, unknown> = {};
  for (const row of rows) {
    const next = row.payload as Record<string, unknown> & { addedExternalUrls?: { url: string }[] };
    for (const entry of next.addedExternalUrls ?? [])
      if (!urls.has(entry.url)) urls.set(entry.url, entry);
    payload = { ...payload, ...next };
  }
  return urls.size === 0 ? payload : { ...payload, addedExternalUrls: [...urls.values()] };
}

function mergeableThought(row: OutboxRow): boolean {
  const payload = row.payload as Record<string, unknown>;
  return (
    row.delivery === "progress" &&
    row.op === "activity" &&
    payload["kind"] === "thought" &&
    payload["ephemeral"] !== true &&
    payload["action"] === undefined &&
    typeof payload["body"] === "string"
  );
}

function followingThoughts(head: OutboxRow, others: readonly OutboxRow[]): OutboxRow[] {
  const merged: OutboxRow[] = [];
  for (const other of others) {
    if (other.id < head.id || other.priority > 5) continue;
    if (!mergeableThought(other) || (other.payload as { id?: unknown }).id !== undefined) break;
    merged.push(other);
  }
  return merged;
}

/** Suffix of the one fresh delivery a dead elicitation gets. */
const ELICITATION_REDELIVERY_SUFFIX = ":redelivery";
/** Suffix of the delivery that replaces a twice-dead elicitation of a question with linked records. */
export const ELICITATION_REASK_SUFFIX = ":reask";

/**
 * The work item an outbox row belongs to: the payload's item, the run that wrote it,
 * the question it asks, or the item whose session it is ordered on.
 */
export const OUTBOX_ITEM_SQL = (row: string) => `COALESCE(
  (SELECT i.id FROM work_item i WHERE i.id = ${jsonText(`${row}.payload`, "itemId")}),
  (SELECT r.item_id FROM run r WHERE r.id = ${row}.activity_run_id),
  (SELECT q.item_id FROM question q WHERE q.id = ${jsonText(`${row}.payload`, "questionId")}),
  (SELECT i.id FROM work_item i WHERE ${row}.ordering_key IS NOT NULL
    AND i.session_key = ${row}.ordering_key ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
)`;

export function* outboxItemIdSteps(q: Q, id: number) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ itemId: sql<string | null>`${sql.raw(OUTBOX_ITEM_SQL("outbox"))}` })
      .from(outbox)
      .where(eq(outbox.id, id)),
  );
  return row?.itemId ?? null;
}

export function oneLine(text: string, max = 200): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * A row just went dead. Journal it, and give an elicitation whose item still waits for
 * an answer one fresh delivery, so the person has something to answer. The dead row is
 * dropped in its favour; otherwise it would block the session's ordering key.
 * When the redelivery dies too, a job asks the question again, once per question lineage.
 * Anything still dead is listed on the issue page with a retry.
 */
function* settleDeadOutboxSteps(q: Q, row: OutboxRow, error: string, now: number): Steps<boolean> {
  const { job, outbox, question, workItem } = q.t;
  const itemId = yield* outboxItemIdSteps(q, row.id);
  journal(
    `outbox ${row.id} ${row.target}.${row.op} dead item=${itemId ?? "-"} attempts=${row.attempts}/${row.maxAttempts} error=${oneLine(error)}`,
  );
  if (row.op !== "elicitation" || itemId === null) return false;
  const item = yield* q.one(
    q.orm.select({ state: workItem.state }).from(workItem).where(eq(workItem.id, itemId)),
  );
  if (item?.state !== "awaiting_input") return false;
  const stored = yield* getOutboxSteps(q, row.id);
  const questionId = (stored?.payload as { questionId?: unknown } | undefined)?.questionId;
  let open = false;
  if (typeof questionId === "string") {
    const asked = yield* q.one(
      q.orm
        .select({ status: question.status, cancelledAt: question.cancelledAt })
        .from(question)
        .where(eq(question.id, questionId)),
    );
    open = asked?.status === "open" && asked.cancelledAt === null;
    if (!open) return false;
  }
  const lastChance =
    row.idempotencyKey.endsWith(ELICITATION_REDELIVERY_SUFFIX) ||
    row.idempotencyKey.endsWith(ELICITATION_REASK_SUFFIX);
  if (lastChance) {
    const stays = () => {
      journal(
        `outbox ${row.id} elicitation dead again item=${itemId}; retry it from the issue page`,
      );
      return false;
    };
    if (!open) return stays();
    // One re-ask per question lineage: a question a re-ask produced counts as its origin.
    const reasked = yield* q.one(
      q.orm
        .select({ origin: jsonField(job.payload, "questionId") })
        .from(job)
        .where(
          and(
            eq(job.queue, JOB_KIND.reaskQuestion),
            eq(jsonField(job.payload, "reaskedAs"), questionId as string),
          ),
        )
        .limit(1),
    );
    const origin = reasked?.origin ?? questionId;
    const key = `${JOB_KIND.reaskQuestion}:${origin}`;
    if (yield* q.one(q.orm.select({ id: job.id }).from(job).where(eq(job.jobKey, key))))
      return stays();
    const { inserted } = yield* enqueueJobOnceSteps(q, {
      queue: JOB_KIND.reaskQuestion,
      jobKey: key,
      payload: { itemId, questionId },
      now,
    });
    journal(
      `outbox ${row.id} elicitation dead again item=${itemId}; re-asking question ${questionId}`,
    );
    return inserted;
  }
  const id = yield* insertOutboxSteps(
    q,
    {
      target: row.target,
      op: row.op,
      ...(row.orderingKey === null ? {} : { orderingKey: row.orderingKey }),
      idempotencyKey: `${row.idempotencyKey}${ELICITATION_REDELIVERY_SUFFIX}`,
      payload: stored?.payload ?? row.payload,
      priority: row.priority,
      ...(row.delivery === undefined ? {} : { delivery: row.delivery }),
      ...(row.generation === undefined ? {} : { generation: row.generation }),
      now,
    },
    true,
  );
  if (id === null || (yield* getOutboxSteps(q, id))?.status !== "pending") return false;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: `Dead: ${oneLine(error)} Re-enqueued as outbox ${id}.` })
      .where(and(eq(outbox.id, row.id), eq(outbox.status, "dead"))),
  );
  journal(`outbox ${row.id} elicitation re-enqueued as outbox ${id} item=${itemId}`);
  return false;
}

export const QUESTIONS_NOT_MIRRORED = "Questions are not mirrored to the Linear agent session.";

/**
 * A question, its reminder, its link on the session and the note that it was answered in Paws all
 * belong to the question mirror. With the mirror switched off they are stored as dropped, so the
 * question is asked and answered on the Paws session page only.
 */
function* unmirroredQuestionSteps(q: Q, row: NewOutbox): Steps<boolean> {
  if (row.target !== "linear") return false;
  const question =
    row.op === "elicitation" ||
    (row.op === "linear.session.links" && row.idempotencyKey.startsWith("link-ask-url")) ||
    (row.op === "activity" && row.idempotencyKey.startsWith("paws-answer:"));
  return question && !(yield* linearQuestionMirrorSteps(q));
}

export const NO_LINEAR_SESSION = "This work has no Linear agent session.";

/**
 * A Linear row for work with no source: the item has no Linear issue and no Linear session, so the
 * row is stored as dropped and its activity stays on the Paws session's timeline alone.
 */
function* pawsOnlyLinearRowSteps(q: Q, row: NewOutbox): Steps<boolean> {
  if (row.target !== "linear") return false;
  const named = (row.payload as { itemId?: unknown } | undefined)?.itemId;
  // A Stop, Pause or take-over response names no item: with no Linear session its ordering key
  // falls back to the item's id.
  const itemId = typeof named === "string" ? named : row.orderingKey;
  if (typeof itemId !== "string" || itemId === "") return false;
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({ linearIssueId: workItem.linearIssueId, sessionKey: workItem.sessionKey })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  return item != null && item.linearIssueId === null && item.sessionKey === null;
}

/**
 * A Linear session activity is also an entry of the Paws session's own timeline. The ordering key
 * of a Linear activity is the Linear session id, which is the item's Paws session id too.
 */
function* recordSessionTimelineSteps(q: Q, row: NewOutbox, now: number): Steps<void> {
  if (row.target !== "linear" || row.op !== "activity" || !row.orderingKey) return;
  const payload = (row.payload ?? {}) as {
    kind?: unknown;
    body?: unknown;
    itemId?: unknown;
    ephemeral?: unknown;
  };
  if (!isSessionActivityKind(payload.kind) || typeof payload.body !== "string") return;
  if (payload.ephemeral === true) return;
  yield* recordSessionActivitySteps(q, {
    sessionId: row.orderingKey,
    itemId: typeof payload.itemId === "string" ? payload.itemId : null,
    kind: payload.kind,
    body: payload.body,
    sourceKey: `outbox:${row.idempotencyKey}`,
    now,
  });
}

function* insertOutboxSteps(q: Q, row: NewOutbox, ignore = false) {
  const { outbox, workItem } = q.t;
  const now = row.now ?? Date.now();
  const delivery = row.delivery ?? deliveryKind(row);
  const fence = row.orderingKey
    ? yield* getFenceSteps(q, row.target, row.orderingKey)
    : { generation: 0, stopped: false };
  const generation = row.generation ?? fence.generation;
  const terminal =
    row.orderingKey &&
    (delivery === "progress" ||
      (delivery === "critical" &&
        (row.op === "elicitation" ||
          ["thought", "action"].includes((row.payload as { kind?: string })?.kind ?? "")))) &&
    (yield* q.one(
      q.orm
        .select({ id: outbox.id })
        .from(outbox)
        .where(
          and(
            eq(outbox.target, row.target),
            eq(outbox.orderingKey, row.orderingKey),
            eq(outbox.deliveryGeneration, generation),
            inArray(outbox.deliveryKind, ["terminal", "stop"]),
            ne(outbox.status, "dropped"),
          ),
        )
        .limit(1),
    ));
  const pawsOnly = yield* pawsOnlyLinearRowSteps(q, row);
  const unmirrored = !pawsOnly && (yield* unmirroredQuestionSteps(q, row));
  const blocked =
    generation !== fence.generation ||
    (fence.stopped && delivery !== "stop") ||
    Boolean(terminal) ||
    unmirrored ||
    pawsOnly;
  const repeated =
    blocked ||
    row.deduplicateThought === false ||
    (yield* q.one(
      q.orm
        .select({ one: sql`1` })
        .from(outbox)
        .where(eq(outbox.idempotencyKey, row.idempotencyKey)),
    ))
      ? null
      : yield* repeatedThoughtSteps(q, row, generation);
  if (repeated !== null) return repeated;
  const progressActivity =
    Boolean(row.orderingKey) &&
    row.target === "linear" &&
    delivery === "progress" &&
    row.op === "activity";
  const itemId = (row.payload as { itemId?: string } | undefined)?.itemId ?? null;
  const insert = q.orm.insert(outbox).values({
    target: row.target,
    op: row.op,
    orderingKey: row.orderingKey ?? null,
    idempotencyKey: row.idempotencyKey,
    payload: row.payload ?? {},
    priority: row.priority ?? deliveryPriority(delivery),
    notBefore: row.notBefore ?? 0,
    createdAt: now,
    maxAttempts: row.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS,
    deliveryKind: delivery,
    deliveryGeneration: generation,
    status: blocked ? "dropped" : "pending",
    error: pawsOnly
      ? NO_LINEAR_SESSION
      : unmirrored
        ? QUESTIONS_NOT_MIRRORED
        : blocked
          ? "Rejected by the persisted session fence."
          : null,
    activityRunId: sql`(SELECT ${workItem.currentRunId} FROM ${workItem} WHERE ${workItem.id} = ${itemId})`,
  });
  const inserted = yield* q.one(
    ignore
      ? insert.onConflictDoNothing().returning({ id: outbox.id })
      : insert.returning({ id: outbox.id }),
  );
  if (inserted && !blocked) outboxReadyAt(q, 0, row.notBefore ?? 0);
  if (inserted && (!blocked || pawsOnly)) yield* recordSessionTimelineSteps(q, row, now);
  if (inserted && !blocked && row.orderingKey && !row.op.startsWith("linear.session."))
    yield* q.exec(
      q.orm
        .update(outbox)
        .set({ notBefore: 0 })
        .where(
          and(
            eq(outbox.target, row.target),
            eq(outbox.orderingKey, row.orderingKey),
            ne(outbox.id, inserted.id),
            eq(outbox.status, "pending"),
            eq(outbox.attempts, 0),
            eq(outbox.deliveryKind, "critical"),
            eq(outbox.op, "activity"),
            gt(outbox.notBefore, now),
          ),
        ),
    );
  const ephemeral = sql.raw(jsonOne("payload", "ephemeral"));
  const kind = sql.raw(jsonText("payload", "kind"));
  if (inserted && !blocked && row.target === "linear" && delivery === "progress") {
    yield* q.exec(
      q.orm
        .update(outbox)
        .set({ status: "dropped", error: "Superseded by a newer canonical run." })
        .where(
          sql`target='linear' AND ordering_key=${row.orderingKey ?? null} AND status='pending'
            AND locked_by IS NULL AND delivery_kind='progress' AND op = 'activity'
            AND ${ephemeral}
            AND activity_run_id IS NOT NULL AND activity_run_id<>(
              SELECT activity_run_id FROM outbox WHERE id=${inserted.id}
            )`,
        ),
    );
  }
  if (inserted && !blocked && progressActivity) {
    yield* q.exec(
      q.orm
        .update(outbox)
        .set({ status: "dropped", error: "Superseded by newer progress." })
        .where(
          sql`target = ${row.target} AND ordering_key = ${row.orderingKey!}
            AND delivery_generation = ${generation} AND id < ${inserted.id}
            AND status = 'pending' AND attempts = 0 AND locked_by IS NULL
            AND delivery_kind = 'progress' AND op = 'activity'
            AND ${ephemeral} AND ${kind} IN ('thought', 'action')`,
        ),
    );
  }
  if (
    !inserted ||
    blocked ||
    !row.orderingKey ||
    !(
      ["critical", "terminal", "stop"].includes(delivery) ||
      (delivery === "ordered" && row.op === "elicitation")
    )
  )
    return inserted?.id ?? null;
  const supersedesCritical =
    delivery === "terminal"
      ? sql`OR (op='elicitation' AND delivery_kind IN ('critical', 'ordered')
            AND COALESCE((SELECT state FROM work_item
              WHERE id = ${sql.raw(OUTBOX_ITEM_SQL("outbox"))}), '') <> 'awaiting_input')
          OR (delivery_kind = 'critical' AND ${kind} IN ('thought','action'))`
      : sql``;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: "Superseded by a critical session update." })
      .where(
        sql`target = ${row.target} AND ordering_key = ${row.orderingKey} AND id < ${inserted.id}
          AND status IN ('pending', 'dead') AND error IS DISTINCT FROM ${WAITING_FOR_ANSWER}
          AND ((delivery_kind = 'progress' AND (op <> 'activity'
            OR ${ephemeral}
            OR COALESCE(${kind},'') NOT IN ('thought','action')))
            ${supersedesCritical})`,
      ),
  );
  return inserted.id;
}

/**
 * A Linear thought whose body equals the session's last sent or pending thought in the same
 * phase is not stored again; the id of that earlier thought is returned instead. A response,
 * an error or a question starts a new phase. An ephemeral line may repeat an ephemeral line:
 * Linear replaces the one it shows, and a pending one is superseded by the newer.
 */
function* repeatedThoughtSteps(q: Q, row: NewOutbox, generation: number) {
  const payload = row.payload as { kind?: unknown; body?: unknown; ephemeral?: unknown };
  if (
    row.target !== "linear" ||
    !row.orderingKey ||
    row.op !== "activity" ||
    payload?.kind !== "thought" ||
    typeof payload.body !== "string"
  )
    return null;
  const { outbox } = q.t;
  const kind = sql.raw(jsonText("payload", "kind"));
  const last = yield* q.one(
    q.orm
      .select({ id: outbox.id, payload: outbox.payload })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, row.orderingKey),
          eq(outbox.deliveryGeneration, generation),
          inArray(outbox.status, ["pending", "sent"]),
          sql`(${outbox.op} = 'elicitation' OR (${outbox.op} = 'activity'
            AND ${kind} IN ('thought', 'response', 'error')))`,
        ),
      )
      .orderBy(desc(outbox.id))
      .limit(1),
  );
  if (last === undefined) return null;
  const stored = last.payload as {
    kind?: unknown;
    body?: unknown;
    ephemeral?: unknown;
  };
  if (stored.kind !== "thought" || typeof stored.body !== "string") return null;
  if (stored.body.trim() !== payload.body.trim()) return null;
  if (payload.ephemeral === true && (stored.ephemeral === true || stored.ephemeral === 1))
    return null;
  return last.id;
}

function deliveryKind(row: NewOutbox): OutboxDelivery {
  if (row.target !== "linear") return "ordered";
  const payload = row.payload as { kind?: string; stateType?: string } | undefined;
  if (row.op === "elicitation") return "critical";
  if (row.op === "status") return payload?.stateType === "completed" ? "status" : "progress";
  if (row.op === "activity") {
    return payload?.kind === "response" || payload?.kind === "error" ? "terminal" : "progress";
  }
  return "ordered";
}

function deliveryPriority(kind: OutboxDelivery): number {
  return kind === "stop"
    ? -1
    : kind === "terminal"
      ? 0
      : kind === "critical"
        ? 1
        : kind === "status"
          ? 3
          : 5;
}

export function* outboxFenceOpenSteps(
  q: Q,
  fence: { target: OutboxTarget; orderingKey: string; generation: number; stop: boolean },
): Steps<boolean> {
  const current = yield* getFenceSteps(q, fence.target, fence.orderingKey);
  return current.generation === fence.generation && (!current.stopped || fence.stop);
}

function* lockFenceSteps(q: Q, target: OutboxTarget, orderingKey: string) {
  yield* q.exec(
    q.orm
      .select({
        lock: sql`pg_advisory_xact_lock(hashtextextended(${`outbox-fence:${target}:${orderingKey}`}, 0))`,
      })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

function* getFenceSteps(q: Q, target: OutboxTarget, orderingKey: string) {
  const { outboxSessionFence: fence } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ generation: fence.generation, stopped: fence.stopped })
      .from(fence)
      .where(and(eq(fence.target, target), eq(fence.orderingKey, orderingKey))),
  );
  return { generation: row?.generation ?? 0, stopped: row?.stopped === 1 };
}

function mapOutbox(row: typeof pgSchema.outbox.$inferSelect): OutboxRow {
  return {
    delivery: row.deliveryKind as OutboxDelivery,
    generation: row.deliveryGeneration,
    id: row.id,
    target: row.target as OutboxTarget,
    op: row.op,
    orderingKey: row.orderingKey,
    idempotencyKey: row.idempotencyKey,
    payload: row.payload,
    priority: row.priority,
    notBefore: row.notBefore,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    status: row.status as OutboxStatus,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
    lockedBy: row.lockedBy,
    lockedUntil: row.lockedUntil,
    error: row.error,
  };
}

export function* linearSessionClosedSteps(q: Q, sessionId: string, generation: number) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, sessionId),
          eq(outbox.deliveryGeneration, generation),
          inArray(outbox.deliveryKind, ["terminal", "stop"]),
          ne(outbox.status, "dropped"),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function* pullRequestReadyQueuedSteps(q: Q, sessionId: string, generation: number) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, sessionId),
          eq(outbox.deliveryGeneration, generation),
          or(
            ilike(outbox.idempotencyKey, "pull-request-ready:%"),
            ilike(outbox.idempotencyKey, "pull-request-opened:%"),
          ),
          ne(outbox.status, "dropped"),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

type SessionActivityDrop = { orderingKey: string; body: string; error: string; now: number };

export function* dropUnsentSessionActivitySteps(q: Q, input: SessionActivityDrop) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: input.error })
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, input.orderingKey),
          eq(outbox.op, "activity"),
          eq(outbox.status, "pending"),
          eq(outbox.attempts, 0),
          unlockedAt(q, input.now),
          eq(jsonField(outbox.payload, "body"), input.body),
        ),
      ),
  );
}

export function* linearOutboxKeyedSteps(q: Q, prefix: string) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          like(outbox.idempotencyKey, `${prefix.replace(/[\\%_]/g, "\\$&")}%`),
          ne(outbox.status, "dropped"),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/** The current delivery generation of a Linear session, 0 before its first fence. */
export function* linearSessionGenerationSteps(q: Q, sessionId: string) {
  return (yield* getFenceSteps(q, "linear", sessionId)).generation;
}

/**
 * Whether this generation has its final response: a pull request ready, merged or closed message.
 * With `rowId`, only a final response queued before that row or already sent counts.
 */
export function* sessionHasFinalResponseSteps(
  q: Q,
  sessionId: string,
  generation: number,
  rowId?: number,
) {
  const { outbox } = q.t;
  const prefixed = ilike;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, sessionId),
          eq(outbox.deliveryGeneration, generation),
          or(
            prefixed(outbox.idempotencyKey, "pull-request-ready:%"),
            prefixed(outbox.idempotencyKey, "merged:%"),
            prefixed(outbox.idempotencyKey, "closed:%"),
          ),
          ne(outbox.status, "dropped"),
          rowId === undefined ? undefined : or(lt(outbox.id, rowId), eq(outbox.status, "sent")),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function* sessionPullRequestOpenSteps(
  q: Q,
  sessionId: string,
  generation: number,
  rowId?: number,
) {
  const { outbox } = q.t;
  const prefixed = ilike;
  const row = yield* q.one(
    q.orm
      .select({ key: outbox.idempotencyKey })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, sessionId),
          lte(outbox.deliveryGeneration, generation),
          or(
            prefixed(outbox.idempotencyKey, "pull-request-ready:%"),
            prefixed(outbox.idempotencyKey, "pull-request-opened:%"),
            prefixed(outbox.idempotencyKey, "merged:%"),
            prefixed(outbox.idempotencyKey, "closed:%"),
          ),
          ne(outbox.status, "dropped"),
          rowId === undefined ? undefined : or(lt(outbox.id, rowId), eq(outbox.status, "sent")),
        ),
      )
      .orderBy(desc(outbox.id))
      .limit(1),
  );
  return /^pull-request-(ready|opened):/.test(row?.key ?? "");
}

export function* outboxKeyExistsSteps(q: Q, idempotencyKey: string) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(outbox)
      .where(eq(outbox.idempotencyKey, idempotencyKey)),
  );
  return row !== undefined;
}

export function* outboxKeyStatusSteps(q: Q, idempotencyKey: string) {
  const { outbox } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ status: outbox.status })
      .from(outbox)
      .where(eq(outbox.idempotencyKey, idempotencyKey)),
  );
  return (row?.status as OutboxStatus | undefined) ?? null;
}

export function* requeueDeadOutboxSteps(q: Q, idempotencyKey: string, now: number) {
  const { outbox } = q.t;
  const revived = yield* q.one(
    q.orm
      .update(outbox)
      .set({ status: "pending", attempts: 0, notBefore: now, error: null })
      .where(and(eq(outbox.idempotencyKey, idempotencyKey), eq(outbox.status, "dead")))
      .returning({ id: outbox.id }),
  );
  if (revived) outboxReadyAt(q, now);
}

export function* dropQuestionElicitationsSteps(q: Q, questionId: string, error: string) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error })
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.op, "elicitation"),
          inArray(outbox.status, ["pending", "dead"]),
          eq(jsonField(outbox.payload, "questionId"), questionId),
        ),
      ),
  );
}

const KEPT_SENT_OUTBOX_KEYS = [
  "pull-request-ready:",
  "merged:",
  "closed:",
  "parent-summary:",
  "link-ask-reminder:",
  "paused-runner:",
];

export function* pruneSentOutboxSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { outbox, question } = q.t;
  const newer = alias(outbox, "newer");
  const prunable = q.orm
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.status, "sent"),
        lt(outbox.sentAt, cutoff),
        notInArray(outbox.deliveryKind, ["terminal", "stop"]),
        or(
          ne(outbox.op, "elicitation"),
          notExists(
            q.orm
              .select({ id: question.id })
              .from(question)
              .where(
                and(
                  eq(question.id, jsonField(outbox.payload, "questionId")),
                  openQuestionFilter(q, outbox.orderingKey),
                ),
              ),
          ),
        ),
        ...KEPT_SENT_OUTBOX_KEYS.map((prefix) => notLike(outbox.idempotencyKey, `${prefix}%`)),
        or(
          isNull(outbox.orderingKey),
          exists(
            q.orm
              .select({ one: sql`1` })
              .from(newer)
              .where(
                and(
                  eq(newer.target, outbox.target),
                  eq(newer.orderingKey, outbox.orderingKey),
                  eq(newer.op, outbox.op),
                  gt(newer.id, outbox.id),
                ),
              ),
          ),
        ),
      ),
    )
    .limit(limit);
  const deleted = yield* q.all(
    q.orm.delete(outbox).where(inArray(outbox.id, prunable)).returning({ id: outbox.id }),
  );
  return deleted.length;
}

export function* pruneStaleOutboxSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { outbox, linearSession, workItem } = q.t;
  const other = alias(outbox, "other");
  const sameSession = and(
    eq(other.target, outbox.target),
    eq(other.orderingKey, outbox.orderingKey),
  );
  const prunable = q.orm
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        lt(outbox.createdAt, cutoff),
        or(
          inArray(outbox.status, ["dead", "dropped"]),
          and(
            inArray(outbox.deliveryKind, ["terminal", "stop"]),
            ne(outbox.status, "pending"),
            notExists(
              q.orm
                .select({ one: sql`1` })
                .from(other)
                .where(and(sameSession, gt(other.id, outbox.id))),
            ),
          ),
        ),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(other)
            .where(and(sameSession, eq(other.status, "pending"))),
        ),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(linearSession)
            .innerJoin(workItem, eq(workItem.id, linearSession.activeItemId))
            .where(
              and(
                eq(outbox.target, "linear"),
                eq(linearSession.sessionId, outbox.orderingKey),
                notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
              ),
            ),
        ),
      ),
    )
    .limit(limit);
  const deleted = yield* q.all(
    q.orm.delete(outbox).where(inArray(outbox.id, prunable)).returning({ id: outbox.id }),
  );
  return deleted.length;
}
