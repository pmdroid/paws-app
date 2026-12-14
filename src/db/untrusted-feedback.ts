import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { ulid } from "../core";
import type { Q, Steps } from "./db";

export type UntrustedFeedbackKind = "review" | "review_comment" | "issue_comment" | "review_reply";

export type UntrustedFeedback = {
  id: string;
  itemId: string;
  repository: string;
  pullNumber: number;
  kind: UntrustedFeedbackKind;
  githubId: number;
  authorLogin: string | null;
  authorGithubId: number | null;
  linked: boolean;
  permission: string | null;
  url: string | null;
  body: string;
  createdAt: number;
};

export const UNTRUSTED_FEEDBACK_BODY_LIMIT = 2_000;

export function untrustedFeedbackOutboxKey(id: string): string {
  return `untrusted-feedback:${id}`;
}

export function* recordUntrustedFeedbackSteps(
  q: Q,
  input: Omit<UntrustedFeedback, "id">,
): Steps<UntrustedFeedback | null> {
  const { untrustedPullFeedback } = q.t;
  const row = {
    ...input,
    id: ulid(input.createdAt),
    body: input.body.slice(0, UNTRUSTED_FEEDBACK_BODY_LIMIT),
  };
  const inserted = yield* q.all(
    q.orm
      .insert(untrustedPullFeedback)
      .values(row)
      .onConflictDoNothing()
      .returning({ id: untrustedPullFeedback.id }),
  );
  return inserted.length === 0 ? null : row;
}

export function* untrustedFeedbackPostedSinceSteps(
  q: Q,
  feedback: UntrustedFeedback,
  since: number,
): Steps<boolean> {
  const { untrustedPullFeedback: t, outbox } = q.t;
  const author = yield* lockAuthorSteps(q, feedback);
  const earlier = yield* q.all(
    q.orm
      .select({ id: t.id })
      .from(t)
      .where(
        and(eq(t.itemId, feedback.itemId), author, gt(t.createdAt, since), ne(t.id, feedback.id)),
      ),
  );
  if (earlier.length === 0) return false;
  const posted = yield* q.all(
    q.orm
      .select({ id: outbox.id })
      .from(outbox)
      .where(
        inArray(
          outbox.idempotencyKey,
          earlier.map(({ id }) => untrustedFeedbackOutboxKey(id)),
        ),
      ),
  );
  return posted.length > 0;
}

export function* getUntrustedFeedbackSteps(q: Q, id: string): Steps<UntrustedFeedback | null> {
  const { untrustedPullFeedback } = q.t;
  const row = yield* q.one(
    q.orm.select().from(untrustedPullFeedback).where(eq(untrustedPullFeedback.id, id)),
  );
  return row === undefined ? null : { ...row, kind: row.kind as UntrustedFeedbackKind };
}

function* lockAuthorSteps(q: Q, feedback: UntrustedFeedback) {
  const t = q.t.untrustedPullFeedback;
  const key = JSON.stringify([
    "untrusted-feedback",
    feedback.itemId,
    feedback.authorGithubId ?? feedback.authorLogin ?? "",
  ]);
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
  return feedback.authorGithubId === null
    ? eq(t.authorLogin, feedback.authorLogin ?? "")
    : eq(t.authorGithubId, feedback.authorGithubId);
}

export function* claimUntrustedFeedbackNoticeSteps(
  q: Q,
  id: string,
  now: number,
  windowMs: number,
): Steps<UntrustedFeedback | null> {
  const t = q.t.untrustedPullFeedback;
  const row = yield* getUntrustedFeedbackSteps(q, id);
  if (row === null) return null;
  const author = yield* lockAuthorSteps(q, row);
  const claimed = yield* q.one(q.orm.select({ at: t.noticeClaimedAt }).from(t).where(eq(t.id, id)));
  if (claimed?.at != null && claimed.at > now - windowMs) return row;
  const recent = yield* q.all(
    q.orm
      .select({ id: t.id })
      .from(t)
      .where(
        and(eq(t.itemId, row.itemId), author, ne(t.id, id), gt(t.noticeClaimedAt, now - windowMs)),
      ),
  );
  if (recent.length > 0) return null;
  yield* q.exec(q.orm.update(t).set({ noticeClaimedAt: now }).where(eq(t.id, id)));
  return row;
}
