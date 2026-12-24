import {
  and,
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
import type { issueProviderEvent } from "./schema-pg";

/** What core did with a provider event. */
export type IssueProviderEventOutcome =
  /** Core acted on it. */
  | "handled"
  /** Core refused it: the actor isn't allowed, the provider isn't connected, or similar. */
  | "refused"
  /** An event for the same issue that happened later was already handled. */
  | "stale"
  /** It kept failing and core stopped trying. */
  | "failed";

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
  closeOutcome?: IssueClosedOutcome | null;
  occurredAtMs: number;
};

/** The de-duplication key of a provider event: one row per instance and event id. */
export function issueProviderEventKey(instance: string, eventId: string): string {
  return `${instance}:${eventId}`;
}

function recordOf(row: typeof issueProviderEvent.$inferSelect): IssueProviderEventRecord {
  return {
    dedupeKey: row.dedupeKey,
    instance: row.instance,
    eventId: row.eventId,
    externalId: row.externalId,
    key: row.issueKey,
    event: row.event as IssueProviderEventRecord["event"],
    actorId: row.actorId,
    closeOutcome: row.closeOutcome as IssueProviderEventRecord["closeOutcome"],
    source: row.source as IssueProviderEventRecord["source"],
    deliveryId: row.deliveryId,
    occurredAtMs: row.occurredAtMs,
    receivedAt: row.receivedAt,
    attempts: row.attempts,
    outcome: row.outcome as IssueProviderEventOutcome | null,
    lastError: row.lastError,
  };
}

/**
 * Store verified provider events. An event already stored under the same instance and event id is
 * left as it is, except a start that waits for its actor: an event that names one completes it.
 * The result lists the keys this call added or completed.
 */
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
          deliveryId: input.deliveryId,
          occurredAtMs: event.occurredAtMs,
          receivedAt: input.now,
        })),
      )
      .onConflictDoUpdate({
        target: table.dedupeKey,
        set: {
          actorId: sql`excluded.actor_id`,
          issueKey: sql`coalesce(excluded.issue_key, ${table.issueKey})`,
          source: sql`excluded.source`,
          deliveryId: sql`excluded.delivery_id`,
          nextAttemptAt: null,
        },
        setWhere: and(
          eq(table.event, "start_requested"),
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

/**
 * Claim the next unhandled event. Events of one issue are claimed one at a time, oldest first, so a
 * close never overtakes the start it follows. A start that waits for its actor holds up nothing.
 */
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

/**
 * Whether a later event of the same issue already supersedes this one: a later close, or a later
 * event of the same kind. A later edit never makes an earlier start request stale.
 */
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

/** Which of these issues have a close that Paws stored at or after `since`, handled or not. */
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
          // A withdrawn issue is still open.
          or(isNull(table.closeOutcome), ne(table.closeOutcome, "withdrawn")),
          gte(table.receivedAt, input.since),
        ),
      ),
  );
  return new Set(rows.map((row) => row.externalId));
}

/** Record what core did with a claimed event. Only the claim's owner can settle it. */
export function* settleIssueProviderEventSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; outcome: IssueProviderEventOutcome; now: number; error?: string },
): Steps<boolean> {
  const table = q.t.issueProviderEvent;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        outcome: input.outcome,
        handledAt: input.now,
        claimedBy: null,
        claimExpiresAt: null,
        ...(input.error === undefined ? {} : { lastError: input.error }),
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

/**
 * Let go of a claimed start that names no actor until `until`. When an event that names the actor
 * arrived meanwhile, the start can be claimed again at once.
 */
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

/**
 * Count a failed attempt. Below `maxAttempts` the claim is released until `nextAttemptAt`; at the
 * limit the event is settled as failed. Returns the outcome, or null when the caller lost the claim.
 */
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

/** The active member of a workspace with this email address, matched without case. */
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
