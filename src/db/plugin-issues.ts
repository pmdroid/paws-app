import { and, count, eq, gt, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { pluginIssue } from "./schema-pg";

type PluginIssueRow = typeof pluginIssue.$inferSelect;
type PluginIssueOwner = Pick<PluginIssueRow, "workspaceId" | "package" | "plugin">;

/* Invariant: `checkFrom` is the time of the try that got no answer. Null means that the tracker has made nothing yet. */
export type PluginIssueClaim =
  | { kind: "claimed"; requestId: string; checkFrom: number | null }
  | { kind: "known"; row: PluginIssueRow }
  | { kind: "conflict" }
  | { kind: "limit" };

/* Invariant: One caller at a time holds a request, until `lockedUntil`. A row that is claimed without a lock was refused by the tracker, so it can be sent again. */
export function* claimPluginIssueSteps(
  q: Q,
  owner: PluginIssueOwner,
  request: Pick<PluginIssueRow, "key" | "requestId" | "contentHash" | "provider" | "itemId">,
  at: { now: number; lockedUntil: number; dayStart: number; daily: number },
): Steps<PluginIssueClaim> {
  const issue = q.t.pluginIssue;
  const { now, lockedUntil } = at;
  const scope = JSON.stringify([owner.workspaceId, owner.package, owner.plugin]);
  const mine = and(
    eq(issue.workspaceId, owner.workspaceId),
    eq(issue.package, owner.package),
    eq(issue.plugin, owner.plugin),
  );
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${`plugin-issue:${scope}`}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
  const row = yield* q.one(
    q.orm
      .select()
      .from(issue)
      .where(and(mine, eq(issue.key, request.key))),
  );
  /* Invariant: The tracker made nothing for this key yet, so the request starts over with its newest text. */
  const unsent = row?.state === "claimed" && row.lockedUntil === null;
  if (row && !unsent) {
    if (row.contentHash !== request.contentHash) return { kind: "conflict" };
    if (row.state !== "claimed" || (row.lockedUntil ?? 0) > now) return { kind: "known", row };
    yield* q.exec(
      q.orm.update(issue).set({ lockedUntil }).where(eq(issue.requestId, row.requestId)),
    );
    return { kind: "claimed", requestId: row.requestId, checkFrom: row.updatedAt };
  }
  const today = yield* q.one(
    q.orm
      .select({ made: count() })
      .from(issue)
      .where(
        and(
          mine,
          gt(issue.createdAt, at.dayStart),
          or(ne(issue.state, "claimed"), isNotNull(issue.lockedUntil)),
        ),
      ),
  );
  if ((today?.made ?? 0) >= at.daily) return { kind: "limit" };
  const times = { lockedUntil, createdAt: now, updatedAt: now };
  if (row) {
    const { contentHash, provider, itemId } = request;
    yield* q.exec(
      q.orm
        .update(issue)
        .set({ contentHash, provider, itemId, ...times })
        .where(eq(issue.requestId, row.requestId)),
    );
    return { kind: "claimed", requestId: row.requestId, checkFrom: null };
  }
  yield* q.exec(
    q.orm.insert(issue).values({
      ...owner,
      ...request,
      state: "claimed",
      ...times,
    }),
  );
  return { kind: "claimed", requestId: request.requestId, checkFrom: null };
}

export function* finishPluginIssueSteps(
  q: Q,
  requestId: string,
  result:
    | { state: "created"; issueKey: string; issueUrl: string; updatedAt: number }
    | { state: "uncertain"; updatedAt: number }
    | { lockedUntil: number | null },
): Steps<void> {
  const { pluginIssue: issue } = q.t;
  yield* q.exec(
    q.orm
      .update(issue)
      .set({ lockedUntil: null, ...result })
      .where(and(eq(issue.requestId, requestId), eq(issue.state, "claimed"))),
  );
}
