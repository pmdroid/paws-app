import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  min,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { type Db, type Q } from "./db";
import type { inboxEvent } from "./schema-pg";

export type ClaimedInboxRow = Omit<typeof inboxEvent.$inferSelect, "payload"> & { payload: string };

type InboxColumns = Record<
  "handled" | "action" | "signal" | "lockedUntil" | "sessionId" | "issueId",
  AnyPgColumn
>;

type Claim = { owner: string; now: number; leaseMs: number };

function queued(table: InboxColumns): SQL {
  return and(
    eq(table.handled, 0),
    inArray(table.action, ["created", "prompted"]),
    or(isNull(table.signal), ne(table.signal, "stop")),
  )!;
}

function free(table: InboxColumns, now: number): SQL {
  return or(isNull(table.lockedUntil), lte(table.lockedUntil, now))!;
}

function claimed(
  q: Q,
  row: Q["t"]["inboxEvent"]["$inferSelect"] | undefined,
): ClaimedInboxRow | null {
  if (row === undefined) return null;
  return {
    ...row,
    payload: JSON.stringify(row.payload),
  };
}

export function* claimNextInboxEventSteps(q: Q, claim: Claim, acknowledgementOnly?: true) {
  const { inboxEvent, outbox } = q.t;
  const candidate = alias(inboxEvent, "candidate");
  const earlier = alias(inboxEvent, "earlier");
  const lane = (table: InboxColumns) => sql`COALESCE(${table.sessionId}, ${table.issueId})`;
  const head = q.orm
    .select({ dedupeKey: candidate.dedupeKey })
    .from(candidate)
    .where(
      and(
        queued(candidate),
        free(candidate, claim.now),
        or(isNull(candidate.nextAttemptAt), lte(candidate.nextAttemptAt, claim.now)),
        acknowledgementOnly
          ? and(
              eq(candidate.action, "created"),
              isNotNull(candidate.sessionId),
              notExists(
                q.orm
                  .select({ id: outbox.id })
                  .from(outbox)
                  .where(
                    and(
                      eq(
                        outbox.idempotencyKey,
                        sql`'ack:' || ${candidate.dedupeKey} || ':thought'`,
                      ),
                      eq(outbox.status, "sent"),
                    ),
                  ),
              ),
            )
          : undefined,
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(earlier)
            .where(
              and(
                queued(earlier),
                sql`${lane(earlier)} = ${lane(candidate)}`,
                or(
                  lt(earlier.receivedAt, candidate.receivedAt),
                  and(
                    eq(earlier.receivedAt, candidate.receivedAt),
                    lt(earlier.dedupeKey, candidate.dedupeKey),
                  ),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(candidate.receivedAt, candidate.dedupeKey)
    .limit(1);
  const row = yield* q.one(
    q.orm
      .update(inboxEvent)
      .set({ lockedBy: claim.owner, lockedUntil: claim.now + claim.leaseMs })
      .where(
        and(inArray(inboxEvent.dedupeKey, head), queued(inboxEvent), free(inboxEvent, claim.now)),
      )
      .returning(),
  );
  return claimed(q, row);
}

export async function claimNextInboxEvent(
  store: Db,
  claim: Claim,
  acknowledgementOnly?: true,
): Promise<ClaimedInboxRow | null> {
  return store.run((q) => claimNextInboxEventSteps(q, claim, acknowledgementOnly));
}

export function* newerDuplicatePromptSteps(q: Q, dedupeKey: string, createdAtMs?: number) {
  const { inboxEvent } = q.t;
  const later = alias(inboxEvent, "later");
  const row = yield* q.one(
    q.orm
      .select({ dedupeKey: later.dedupeKey })
      .from(later)
      .innerJoin(inboxEvent, eq(inboxEvent.dedupeKey, dedupeKey))
      .where(
        and(
          queued(later),
          eq(inboxEvent.action, "prompted"),
          eq(later.action, "prompted"),
          eq(later.sessionId, inboxEvent.sessionId),
          sql`${later.body} IS NOT DISTINCT FROM ${inboxEvent.body}`,
          sql`${later.signal} IS NOT DISTINCT FROM ${inboxEvent.signal}`,
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(q.t.outbox)
              .where(
                and(
                  eq(q.t.outbox.idempotencyKey, sql`'prompt-refused:' || ${inboxEvent.dedupeKey}`),
                  ne(q.t.outbox.status, "sent"),
                ),
              ),
          ),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(q.t.linearStopReceipt)
              .where(
                and(
                  eq(q.t.linearStopReceipt.sessionId, inboxEvent.sessionId),
                  gte(q.t.linearStopReceipt.createdAt, createdAtMs ?? inboxEvent.updatedAtMs),
                ),
              ),
          ),
          or(
            lt(inboxEvent.receivedAt, later.receivedAt),
            and(
              eq(inboxEvent.receivedAt, later.receivedAt),
              lt(inboxEvent.dedupeKey, later.dedupeKey),
            ),
          ),
        ),
      )
      .orderBy(desc(later.receivedAt), desc(later.dedupeKey))
      .limit(1),
  );
  return row?.dedupeKey ?? null;
}

export async function newerDuplicatePrompt(
  store: Db,
  dedupeKey: string,
  createdAtMs?: number,
): Promise<string | null> {
  return store.run((q) => newerDuplicatePromptSteps(q, dedupeKey, createdAtMs));
}

export function* inboxBacklogSteps(q: Q, now: number) {
  const { inboxEvent } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ depth: count(), oldestAt: min(inboxEvent.receivedAt) })
      .from(inboxEvent)
      .where(queued(inboxEvent)),
  );
  return { depth: Number(row?.depth ?? 0), oldestAt: Number(row?.oldestAt ?? now) };
}

export function* claimInboxEventSteps(q: Q, dedupeKey: string, claim: Claim) {
  const { inboxEvent } = q.t;
  const row = yield* q.one(
    q.orm
      .update(inboxEvent)
      .set({ lockedBy: claim.owner, lockedUntil: claim.now + claim.leaseMs })
      .where(
        and(
          eq(inboxEvent.dedupeKey, dedupeKey),
          eq(inboxEvent.handled, 0),
          free(inboxEvent, claim.now),
        ),
      )
      .returning(),
  );
  return claimed(q, row);
}

export async function claimInboxEvent(
  store: Db,
  dedupeKey: string,
  claim: Claim,
): Promise<ClaimedInboxRow | null> {
  return store.run((q) => claimInboxEventSteps(q, dedupeKey, claim));
}

export function* renewInboxClaimSteps(q: Q, dedupeKey: string, claim: Claim) {
  const { inboxEvent } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(inboxEvent)
      .set({ lockedUntil: claim.now + claim.leaseMs })
      .where(and(eq(inboxEvent.dedupeKey, dedupeKey), eq(inboxEvent.lockedBy, claim.owner)))
      .returning({ dedupeKey: inboxEvent.dedupeKey }),
  );
  return rows.length > 0;
}

export async function renewInboxClaim(
  store: Db,
  dedupeKey: string,
  claim: Claim,
): Promise<boolean> {
  return store.run((q) => renewInboxClaimSteps(q, dedupeKey, claim));
}

export function* releaseInboxClaimSteps(q: Q, dedupeKey: string, owner: string) {
  const { inboxEvent } = q.t;
  yield* q.exec(
    q.orm
      .update(inboxEvent)
      .set({ lockedBy: null, lockedUntil: null })
      .where(and(eq(inboxEvent.dedupeKey, dedupeKey), eq(inboxEvent.lockedBy, owner))),
  );
}

export async function releaseInboxClaim(
  store: Db,
  dedupeKey: string,
  owner: string,
): Promise<void> {
  return store.run((q) => releaseInboxClaimSteps(q, dedupeKey, owner));
}

export function* clearSyncCursorSteps(q: Q, name: string, through?: number) {
  const cursor = q.t.syncCursor;
  const cutoff = through === undefined ? undefined : lte(cursor.cursorMs, through);
  yield* q.exec(q.orm.delete(cursor).where(and(eq(cursor.name, name), cutoff)));
}

export async function clearSyncCursor(store: Db, name: string): Promise<void> {
  return store.run((q) => clearSyncCursorSteps(q, name));
}
