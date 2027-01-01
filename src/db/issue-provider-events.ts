import { storedRow } from "./stored-row";
import type { IssueProviderEventOutcome } from "./schema-pg";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { IssueClosedOutcome } from "../core";
import type { Q, Steps } from "./db";
import { issueProviderEvent } from "./schema-pg";

export type { IssueProviderEventOutcome };

export type IssueProviderEventRecord = {
  dedupeKey: string;
  instance: string;
  eventId: string;
  externalId: string;
  key: string | null;
  event: "start_requested" | "issue_changed" | "issue_closed";
  actorId: string | null;
  closeOutcome: IssueClosedOutcome | null;
  source: "webhook" | "poll";
  deliveryId: string | null;
  occurredAtMs: number;
  receivedAt: number;
  attempts: number;
  outcome: IssueProviderEventOutcome | null;
  lastError: string | null;
};

export type IssueProviderEventInsert = {
  instance: string;
  eventId: string;
  externalId: string;
  key: string | null;
  event: IssueProviderEventRecord["event"];
  actorId: string | null;
  notBeforeMs?: number;
  closeOutcome?: IssueClosedOutcome | null;
  occurredAtMs: number;
};

export function issueProviderEventKey(instance: string, eventId: string): string {
  return `${instance}:${eventId}`;
}

function recordOf(row: typeof issueProviderEvent.$inferSelect): IssueProviderEventRecord {
  storedRow(issueProviderEvent, row, row.dedupeKey);
  return {
    dedupeKey: row.dedupeKey,
    instance: row.instance,
    eventId: row.eventId,
    externalId: row.externalId,
    key: row.issueKey,
    event: row.event as IssueProviderEventRecord["event"],
    actorId: row.actorId,
    closeOutcome: row.closeOutcome,
    source: row.source as IssueProviderEventRecord["source"],
    deliveryId: row.deliveryId,
    occurredAtMs: row.occurredAtMs,
    receivedAt: row.receivedAt,
    attempts: row.attempts,
    outcome: row.outcome,
    lastError: row.lastError,
  };
}

export const DELEGATION_REFUSAL = "Issue was not delegated.";

const DASHBOARD_DELIVERY = "dashboard";
export function dashboardStart(record: IssueProviderEventRecord) {
  return record.source === "poll" && record.deliveryId === DASHBOARD_DELIVERY;
}

function dashboardMarker(table: typeof issueProviderEvent) {
  return and(eq(table.source, "poll"), eq(table.deliveryId, DASHBOARD_DELIVERY));
}

function sameStart(table: typeof issueProviderEvent) {
  return and(
    eq(table.event, "start_requested"),
    sql`excluded.event = ${table.event} AND excluded.instance = ${table.instance}
      AND excluded.event_id = ${table.eventId} AND excluded.external_id = ${table.externalId}`,
  );
}

/* Invariant: A signed webhook may arrive before the dashboard mutation returns.
   Promote its matching start without taking the worker's lease or reopening unrelated refusals. */
export function* commitDashboardStartSteps(
  q: Q,
  event: IssueProviderEventInsert,
  now: number,
): Steps<boolean> {
  if (event.event !== "start_requested") return false;
  const table = q.t.issueProviderEvent;
  const marker = { source: "poll", deliveryId: DASHBOARD_DELIVERY };
  const row = yield* q.one(
    q.orm
      .insert(table)
      .values({
        dedupeKey: issueProviderEventKey(event.instance, event.eventId),
        instance: event.instance,
        eventId: event.eventId,
        externalId: event.externalId,
        issueKey: event.key,
        event: event.event,
        actorId: event.actorId,
        occurredAtMs: event.occurredAtMs,
        receivedAt: now,
        ...marker,
      })
      .onConflictDoUpdate({
        target: table.dedupeKey,
        set: {
          ...marker,
          actorId: sql`coalesce(${table.actorId}, excluded.actor_id)`,
          handledAt: null,
          outcome: null,
          lastError: null,
          nextAttemptAt: null,
        },
        setWhere: and(
          sameStart(table),
          or(
            isNull(table.actorId),
            sql`excluded.actor_id IS NULL OR excluded.actor_id = ${table.actorId}`,
          ),
          or(
            isNull(table.handledAt),
            and(eq(table.outcome, "refused"), eq(table.lastError, DELEGATION_REFUSAL)),
          ),
        ),
      })
      .returning({ dedupeKey: table.dedupeKey }),
  );
  return row !== undefined;
}

export function* commitIssueProviderEventsSteps(
  q: Q,
  events: readonly IssueProviderEventInsert[],
  input: { source: "webhook" | "poll"; deliveryId: string | null; now: number },
): Steps<string[]> {
  if (events.length === 0) return [];
  const table = q.t.issueProviderEvent;
  const unique = new Map<string, IssueProviderEventInsert>();
  for (const event of events) {
    const key = issueProviderEventKey(event.instance, event.eventId);
    if ((unique.get(key)?.actorId ?? null) === null) unique.set(key, event);
  }
  const rows = yield* q.all(
    q.orm
      .insert(table)
      .values(
        [...unique.values()].map((event) => ({
          dedupeKey: issueProviderEventKey(event.instance, event.eventId),
          instance: event.instance,
          eventId: event.eventId,
          externalId: event.externalId,
          issueKey: event.key,
          event: event.event,
          actorId: event.actorId,
          closeOutcome: event.closeOutcome ?? null,
          source: input.source,
          deliveryId: input.source === "poll" ? null : input.deliveryId,
          occurredAtMs: event.occurredAtMs,
          receivedAt: input.now,
          nextAttemptAt: event.notBeforeMs ?? null,
        })),
      )
      .onConflictDoUpdate({
        target: table.dedupeKey,
        set: {
          actorId: sql`excluded.actor_id`,
          issueKey: sql`coalesce(excluded.issue_key, ${table.issueKey})`,
          source: sql`CASE WHEN ${dashboardMarker(table)} THEN ${table.source} ELSE excluded.source END`,
          deliveryId: sql`CASE WHEN ${dashboardMarker(table)} THEN ${table.deliveryId} ELSE excluded.delivery_id END`,
          nextAttemptAt: sql`excluded.next_attempt_at`,
        },
        setWhere: and(
          sameStart(table),
          isNull(table.handledAt),
          isNull(table.actorId),
          sql`excluded.actor_id IS NOT NULL`,
        ),
      })
      .returning({ dedupeKey: table.dedupeKey }),
  );
  return rows.map((row) => row.dedupeKey);
}

export function* issueProviderEventSteps(
  q: Q,
  dedupeKey: string,
): Steps<IssueProviderEventRecord | null> {
  const table = q.t.issueProviderEvent;
  const row = yield* q.one(q.orm.select().from(table).where(eq(table.dedupeKey, dedupeKey)));
  return row ? recordOf(row) : null;
}

export function* nextIssueProviderAttemptSteps(q: Q, after: number) {
  const table = q.t.issueProviderEvent;
  const row = yield* q.one(
    q.orm
      .select({ at: table.nextAttemptAt })
      .from(table)
      .where(and(isNull(table.handledAt), gt(table.nextAttemptAt, after)))
      .orderBy(asc(table.nextAttemptAt))
      .limit(1),
  );
  return row?.at ?? null;
}

/* Why: Claim the next unhandled event. Events of one issue are claimed one at a time, oldest first, so a close never overtakes the start it follows. A start that waits for its actor holds up nothing. */
export function* claimNextIssueProviderEventSteps(
  q: Q,
  claim: { owner: string; now: number; leaseMs: number },
): Steps<IssueProviderEventRecord | null> {
  const table = q.t.issueProviderEvent;
  const candidate = alias(table, "candidate");
  const earlier = alias(table, "earlier");
  const head = q.orm
    .select({ dedupeKey: candidate.dedupeKey })
    .from(candidate)
    .where(
      and(
        isNull(candidate.handledAt),
        or(isNull(candidate.claimExpiresAt), lte(candidate.claimExpiresAt, claim.now)),
        or(isNull(candidate.nextAttemptAt), lte(candidate.nextAttemptAt, claim.now)),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(earlier)
            .where(
              and(
                isNull(earlier.handledAt),
                eq(earlier.instance, candidate.instance),
                eq(earlier.externalId, candidate.externalId),
                or(ne(earlier.event, "start_requested"), isNotNull(earlier.actorId)),
                // Why: A deferred first attempt leaves room for the original start or its withdrawal. An event that waits for its source has a reason and keeps its place.
                or(
                  gt(earlier.attempts, 0),
                  isNotNull(earlier.lastError),
                  isNull(earlier.nextAttemptAt),
                  lte(earlier.nextAttemptAt, claim.now),
                ),
                or(
                  lt(earlier.occurredAtMs, candidate.occurredAtMs),
                  and(
                    eq(earlier.occurredAtMs, candidate.occurredAtMs),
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
      .update(table)
      .set({ claimedBy: claim.owner, claimExpiresAt: claim.now + claim.leaseMs })
      .where(
        and(
          inArray(table.dedupeKey, head),
          isNull(table.handledAt),
          or(isNull(table.claimExpiresAt), lte(table.claimExpiresAt, claim.now)),
        ),
      )
      .returning(),
  );
  return row ? recordOf(row) : null;
}

/* Invariant: Whether a later event of the same issue already supersedes this one: a later close, or a later event of the same kind. A later edit never makes an earlier start request stale. */
export function* newerIssueProviderEventHandledSteps(
  q: Q,
  record: Pick<
    IssueProviderEventRecord,
    "instance" | "externalId" | "occurredAtMs" | "dedupeKey" | "event"
  >,
): Steps<boolean> {
  const table = q.t.issueProviderEvent;
  const row = yield* q.one(
    q.orm
      .select({ dedupeKey: table.dedupeKey })
      .from(table)
      .where(
        and(
          eq(table.instance, record.instance),
          eq(table.externalId, record.externalId),
          isNotNull(table.handledAt),
          eq(table.outcome, "handled"),
          gt(table.occurredAtMs, record.occurredAtMs),
          inArray(table.event, [...new Set(["issue_closed", record.event])]),
        ),
      )
      .orderBy(desc(table.occurredAtMs))
      .limit(1),
  );
  return row !== undefined;
}

export function* issuesClosedSinceSteps(
  q: Q,
  input: { instance: string; externalIds: readonly string[]; since: number },
): Steps<Set<string>> {
  if (input.externalIds.length === 0) return new Set();
  const table = q.t.issueProviderEvent;
  const rows = yield* q.all(
    q.orm
      .select({ externalId: table.externalId })
      .from(table)
      .where(
        and(
          eq(table.instance, input.instance),
          inArray(table.externalId, [...input.externalIds]),
          eq(table.event, "issue_closed"),
          or(isNull(table.closeOutcome), ne(table.closeOutcome, "withdrawn")),
          gte(table.receivedAt, input.since),
        ),
      ),
  );
  return new Set(rows.map((row) => row.externalId));
}

export function* settleIssueProviderEventSteps(
  q: Q,
  dedupeKey: string,
  input: {
    owner: string;
    outcome: IssueProviderEventOutcome;
    now: number;
    error?: string;
    dashboard?: boolean;
  },
): Steps<boolean> {
  const table = q.t.issueProviderEvent;
  // Why: A dashboard start promoted during dispatch needs another pass under the new policy.
  const staleRefusal =
    !input.dashboard && input.outcome === "refused" && input.error === DELEGATION_REFUSAL;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        outcome: staleRefusal
          ? sql`CASE WHEN ${dashboardMarker(table)} THEN NULL ELSE 'refused' END`
          : input.outcome,
        handledAt: staleRefusal
          ? sql`CASE WHEN ${dashboardMarker(table)} THEN NULL ELSE ${input.now}::bigint END`
          : input.now,
        claimedBy: null,
        claimExpiresAt: null,
        ...(input.error === undefined
          ? {}
          : {
              lastError: staleRefusal
                ? sql`CASE WHEN ${dashboardMarker(table)} THEN NULL ELSE ${input.error}::text END`
                : input.error,
            }),
      })
      .where(
        and(
          eq(table.dedupeKey, dedupeKey),
          eq(table.claimedBy, input.owner),
          isNull(table.handledAt),
        ),
      )
      .returning({ dedupeKey: table.dedupeKey }),
  );
  return rows.length > 0;
}

/* Invariant: Let go of a claimed start that names no actor until `until`. When an event that names the actor arrived meanwhile, the start can be claimed again at once. */
export function* waitForIssueActorSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; until: number; reason: string },
): Steps<void> {
  const table = q.t.issueProviderEvent;
  yield* q.exec(
    q.orm
      .update(table)
      .set({
        claimedBy: null,
        claimExpiresAt: null,
        lastError: input.reason,
        nextAttemptAt: sql`CASE WHEN ${table.actorId} IS NULL THEN ${input.until}::bigint END`,
      })
      .where(and(eq(table.dedupeKey, dedupeKey), eq(table.claimedBy, input.owner))),
  );
}

/* Invariant: Let go of a claimed event until `until`, without counting an attempt. */
export function* deferIssueProviderEventSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; until: number; reason: string },
): Steps<void> {
  const table = q.t.issueProviderEvent;
  yield* q.exec(
    q.orm
      .update(table)
      .set({
        claimedBy: null,
        claimExpiresAt: null,
        lastError: input.reason,
        nextAttemptAt: input.until,
      })
      .where(and(eq(table.dedupeKey, dedupeKey), eq(table.claimedBy, input.owner))),
  );
}

/* Invariant: Count a failed attempt. Below `maxAttempts` the claim is released until `nextAttemptAt`; at the limit the event is settled as failed. Returns the outcome, or null when the caller lost the claim. */
export function* retryIssueProviderEventSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; error: string; nextAttemptAt: number; maxAttempts: number; now: number },
): Steps<"retry" | "failed" | null> {
  const table = q.t.issueProviderEvent;
  const current = yield* q.one(
    q.orm
      .select({ attempts: table.attempts })
      .from(table)
      .where(
        and(
          eq(table.dedupeKey, dedupeKey),
          eq(table.claimedBy, input.owner),
          isNull(table.handledAt),
        ),
      ),
  );
  if (current === undefined) return null;
  const attempts = current.attempts + 1;
  const failed = attempts >= input.maxAttempts;
  yield* q.exec(
    q.orm
      .update(table)
      .set({
        attempts,
        lastError: input.error,
        nextAttemptAt: failed ? null : input.nextAttemptAt,
        claimedBy: null,
        claimExpiresAt: null,
        ...(failed ? { outcome: "failed", handledAt: input.now } : {}),
      })
      .where(and(eq(table.dedupeKey, dedupeKey), eq(table.claimedBy, input.owner))),
  );
  return failed ? "failed" : "retry";
}

export function* issueProviderCursorSteps(
  q: Q,
  instance: string,
): Steps<{ cursor: string | null; polledAt: number } | null> {
  const table = q.t.issueProviderCursor;
  const row = yield* q.one(q.orm.select().from(table).where(eq(table.instance, instance)));
  return row ? { cursor: row.cursor, polledAt: row.polledAt } : null;
}

export function* setIssueProviderCursorSteps(
  q: Q,
  instance: string,
  cursor: string | null,
  now: number,
): Steps<void> {
  const table = q.t.issueProviderCursor;
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ instance, cursor, polledAt: now })
      .onConflictDoUpdate({ target: table.instance, set: { cursor, polledAt: now } }),
  );
}

/* Invariant: The active member of a workspace with this email address, matched without case. */
export function* activeWorkspaceMemberByEmailSteps(
  q: Q,
  email: string,
): Steps<{ workspaceId: string; userId: string; role: string } | null> {
  const { workspaceMember, workspaceUser } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: workspaceMember.workspaceId,
        userId: workspaceMember.userId,
        role: workspaceMember.role,
      })
      .from(workspaceMember)
      .innerJoin(workspaceUser, eq(workspaceUser.id, workspaceMember.userId))
      .where(
        and(
          sql`lower(${workspaceUser.email}) = lower(${email})`,
          eq(workspaceMember.active, 1),
          isNull(workspaceMember.revokedAt),
        ),
      )
      .orderBy(workspaceMember.workspaceId)
      .limit(1),
  );
  return row ?? null;
}
