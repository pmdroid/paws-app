import { isAtSql } from "./work-at";
import { and, asc, eq, isNotNull, isNull, or } from "drizzle-orm";
import { JOB_KIND } from "../core";
import type { Q, Steps } from "./db";
import { enqueueJobSteps } from "./jobs";
import type { workIssue } from "./schema-pg";

export type WorkIssueRow = typeof workIssue.$inferSelect;

/* Why: What a person sees of it. "Stopped" is a start that somebody has to do again. */
export type NewIssueFact = Readonly<{
  state: "creating" | "lost" | "stopped";
  label: string | null;
  reason: string | null;
  since: number;
  nextAt: number | null;
}>;

export function newIssueFact(
  row: Pick<
    WorkIssueRow,
    "state" | "label" | "reason" | "nextAt" | "updatedAt" | "createdAt"
  > | null,
): NewIssueFact | null {
  if (row === null) return null;
  const { label, reason, nextAt, updatedAt, createdAt } = row;
  const known = { label, reason, nextAt };
  if (nextAt !== null) return { state: "creating", ...known, since: createdAt };
  if (row.state === "uncertain") return { state: "lost", ...known, since: updatedAt };
  return reason === null ? null : { state: "stopped", ...known, since: updatedAt };
}

/* Invariant: Called with the lock of the item, like everything here that writes. */
export function* workIssueSteps(q: Q, itemId: string): Steps<WorkIssueRow | null> {
  const { workIssue } = q.t;
  return (yield* q.one(q.orm.select().from(workIssue).where(eq(workIssue.itemId, itemId)))) ?? null;
}

/* Why: Another claim may hold the row, and the job of an earlier try may still be there. A job that comes too early does nothing. */
function* tryAtSteps(q: Q, itemId: string, at: number): Steps<void> {
  yield* enqueueJobSteps(q, { queue: JOB_KIND.workIssue, payload: { itemId }, runAt: at });
}

/* Invariant: A second start of waiting work only has the next try made at once. After a stop, who starts the work decides for whom and for which version. The request stays the same, so the tracker still finds an issue that an earlier try made. */
export function* askWorkIssueSteps(
  q: Q,
  ask: Pick<WorkIssueRow, "itemId" | "requestId" | "workspaceId" | "startedBy" | "version">,
  now: number,
): Steps<void> {
  const { workIssue } = q.t;
  const { itemId, startedBy, version } = ask;
  const row = yield* workIssueSteps(q, itemId);
  if (!row)
    yield* q.exec(
      q.orm
        .insert(workIssue)
        .values({ ...ask, state: "claimed", nextAt: now, createdAt: now, updatedAt: now }),
    );
  else {
    const held = (row.lockedUntil ?? 0) > now;
    const waits = row.nextAt !== null && row.version === version;
    if (!held)
      yield* q.exec(
        q.orm
          .update(workIssue)
          .set({
            nextAt: now,
            updatedAt: now,
            ...(waits ? {} : { startedBy, version, reason: null, tries: 0 }),
            ...(row.state === "created" ? {} : { state: "claimed" }),
          })
          .where(eq(workIssue.itemId, itemId)),
      );
    return yield* tryAtSteps(q, itemId, held ? row.lockedUntil! : now);
  }
  yield* tryAtSteps(q, itemId, now);
}

/* Invariant: One caller at a time holds the request, until `lockedUntil`. Null when there is nothing to do yet. */
export function* holdWorkIssueSteps(
  q: Q,
  itemId: string,
  now: number,
  lockedUntil: number,
): Steps<WorkIssueRow | null> {
  const { workIssue } = q.t;
  const row = yield* workIssueSteps(q, itemId);
  if (!row || row.nextAt === null || row.nextAt > now) return null;
  if ((row.lockedUntil ?? 0) > now) {
    /* Why: Paws may have stopped in the middle of that try, and then nobody else comes back to it. */
    yield* tryAtSteps(q, itemId, row.lockedUntil!);
    return null;
  }
  yield* q.exec(
    q.orm
      .update(workIssue)
      .set({ lockedUntil, updatedAt: now })
      .where(eq(workIssue.itemId, itemId)),
  );
  return { ...row, lockedUntil };
}

/* Invariant: Changes only the try that `held` names. False when a later one took the work over. */
export function* saveWorkIssueSteps(
  q: Q,
  held: Pick<WorkIssueRow, "itemId" | "requestId" | "lockedUntil">,
  change: Partial<Omit<WorkIssueRow, "itemId" | "workspaceId" | "createdAt" | "updatedAt">>,
  now: number,
): Steps<boolean> {
  const { workIssue } = q.t;
  const { itemId, requestId, lockedUntil } = held;
  const rows = yield* q.all(
    q.orm
      .update(workIssue)
      .set({ ...change, updatedAt: now })
      .where(
        and(
          eq(workIssue.itemId, itemId),
          eq(workIssue.requestId, requestId),
          eq(workIssue.lockedUntil, lockedUntil!),
        ),
      )
      .returning({ nextAt: workIssue.nextAt }),
  );
  const next = rows[0];
  if (next?.nextAt && change.lockedUntil === null) yield* tryAtSteps(q, itemId, next.nextAt);
  return !!next;
}

export function* endWorkIssueSteps(q: Q, itemId: string): Steps<void> {
  const { workIssue } = q.t;
  yield* q.exec(q.orm.delete(workIssue).where(eq(workIssue.itemId, itemId)));
}

/* Why: The tracker got the title without line breaks, cut, and with marks that keep an @ from calling anybody. */
const spoken = (title: string) =>
  title
    .replace(/[\u200b\u2060]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);

/* Invariant: The work that this issue was made for, before the work has it. `lost` says that Paws knows no address of its issue, and only the title speaks for it. */
export function* madeIssueWorkSteps(
  q: Q,
  workspaceId: string,
  issue: { instance: string; externalId: string; title: string },
): Steps<{ itemId: string; lost: boolean; lockedUntil: number | null } | null> {
  const { workIssue, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workIssue.itemId,
        externalId: workIssue.issueExternalId,
        lockedUntil: workIssue.lockedUntil,
        title: workItem.title,
      })
      .from(workIssue)
      .innerJoin(workItem, eq(workItem.id, workIssue.itemId))
      .where(
        and(
          eq(workIssue.workspaceId, workspaceId),
          eq(workIssue.instance, issue.instance),
          isAtSql(q, workItem, "start"),
          isNull(workItem.issueExternalId),
          or(
            eq(workIssue.issueExternalId, issue.externalId),
            and(isNull(workIssue.issueExternalId), isNotNull(workIssue.sentAt)),
          ),
        ),
      )
      .orderBy(asc(workIssue.itemId)),
  );
  const row =
    rows.find(({ externalId }) => externalId === issue.externalId) ??
    rows.find(({ title }) => spoken(title ?? "") === spoken(issue.title));
  return row
    ? { itemId: row.itemId, lost: row.externalId === null, lockedUntil: row.lockedUntil }
    : null;
}

/* Invariant: The waiting start is over, but a try that may have made the issue is still known, so the next start looks for it first. */
export function* stopWorkIssueSteps(q: Q, itemId: string, now: number): Steps<void> {
  const { workIssue } = q.t;
  yield* q.exec(
    q.orm
      .update(workIssue)
      .set({ state: "refused", reason: null, nextAt: null, lockedUntil: null, updatedAt: now })
      .where(and(eq(workIssue.itemId, itemId), eq(workIssue.state, "claimed"))),
  );
}

/* Invariant: Only a person's word that the lost issue doesn't exist gives the work another request. */
export function* renewWorkIssueSteps(
  q: Q,
  itemId: string,
  requestId: string,
  now: number,
): Steps<boolean> {
  const { workIssue } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workIssue)
      .set({
        ...{ requestId, state: "refused", reason: null, tries: 0, sentAt: null, updatedAt: now },
      })
      .where(and(eq(workIssue.itemId, itemId), eq(workIssue.state, "uncertain")))
      .returning({ itemId: workIssue.itemId }),
  );
  return rows.length > 0;
}

/* Invariant: A person named the issue that stands for this work. */
export function* nameWorkIssueSteps(
  q: Q,
  itemId: string,
  issue: Pick<
    WorkIssueRow,
    "provider" | "label" | "instance" | "issueExternalId" | "issueKey" | "issueUrl"
  >,
  now: number,
): Steps<boolean> {
  const { workIssue } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workIssue)
      .set({ ...issue, state: "created", reason: null, updatedAt: now })
      .where(and(eq(workIssue.itemId, itemId), eq(workIssue.state, "uncertain")))
      .returning({ itemId: workIssue.itemId }),
  );
  return rows.length > 0;
}

/* Why: Why the start of work that has its issue was refused. Null once it started. */
export function* sayWorkIssueSteps(
  q: Q,
  itemId: string,
  reason: string | null,
  now: number,
): Steps<void> {
  const { workIssue } = q.t;
  yield* q.exec(
    q.orm
      .update(workIssue)
      .set({ reason, updatedAt: now })
      .where(and(eq(workIssue.itemId, itemId), eq(workIssue.state, "created"))),
  );
}

/* Invariant: What the tracker says of the issue that Paws made, when Paws last compared it. */
export function* keepIssueTextSteps(q: Q, itemId: string, textHash: string): Steps<void> {
  const { workIssue } = q.t;
  yield* q.exec(q.orm.update(workIssue).set({ textHash }).where(eq(workIssue.itemId, itemId)));
}

/* Why: Nobody assigned such an issue to Paws, and its source would say that it isn't for Paws. */
export function* issueMadeHereSteps(
  q: Q,
  issue: { provider: string; externalId: string },
): Steps<boolean> {
  const { workIssue } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ itemId: workIssue.itemId })
      .from(workIssue)
      .where(
        and(
          eq(workIssue.provider, issue.provider),
          eq(workIssue.issueExternalId, issue.externalId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
