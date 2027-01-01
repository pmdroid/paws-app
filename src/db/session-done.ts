import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  max,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { repositoryIdOf } from "../core";
import { type Q, type Steps } from "./db";
import { getWorkItemRepositorySteps } from "./repositories";
import type { MessageAbout } from "./session-activity";

export type OpenedSession = {
  itemId: string;
  sessionId: string;
  body: string;
  openedAt: number;
};

const PULL_REQUEST_OPEN: readonly MessageAbout[] = ["ready", "opened"];
const ENDED: readonly MessageAbout[] = ["merged", "closed", "failed", "limit", "stopped"];
const isFinal = (about?: string | null) => /^(ready|merged|closed|stopped)$/.test(about ?? "");

/* Why: A post is recorded as `post:<key>`, and one that also went through the outbox as `outbox:<key>`. */
const postKeyed = (q: Q, prefix: string) =>
  or(
    ...["post:", "outbox:"].map((source) =>
      like(q.t.sessionActivity.sourceKey, `${`${source}${prefix}`.replace(/[\\%_]/g, "\\$&")}%`),
    ),
  );

export function* sessionPostedSteps(
  q: Q,
  sessionId: string,
  about: readonly MessageAbout[],
): Steps<boolean> {
  const { sessionActivity } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: sessionActivity.id })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.sessionId, sessionId), inArray(sessionActivity.about, about)))
      .limit(1),
  );
  return row !== undefined;
}

export function* pullRequestPostedSteps(q: Q, sessionId: string): Steps<boolean> {
  return yield* sessionPostedSteps(q, sessionId, PULL_REQUEST_OPEN);
}

/* Why: Posts of an open pull request keep progress quiet; once the work ended, a retry speaks again. */
export function* pullRequestOpenPostedSteps(q: Q, itemId: string): Steps<boolean> {
  const { sessionActivity } = q.t;
  const latest = (about: readonly MessageAbout[]) =>
    q.one(
      q.orm
        .select({ id: max(sessionActivity.id) })
        .from(sessionActivity)
        .where(and(eq(sessionActivity.itemId, itemId), inArray(sessionActivity.about, about))),
    );
  const opened = (yield* latest(PULL_REQUEST_OPEN))?.id ?? null;
  if (opened === null) return false;
  const ended = (yield* latest(ENDED))?.id ?? null;
  return ended === null || ended < opened;
}

/* Why: When the item last got a note of this kind, or 0. */
export function* lastPostedAtSteps(q: Q, itemId: string, about: MessageAbout): Steps<number> {
  const t = q.t.sessionActivity;
  const row = yield* q.one(
    q.orm
      .select({ at: max(t.createdAt) })
      .from(t)
      .where(and(eq(t.itemId, itemId), eq(t.about, about))),
  );
  return row?.at ?? 0;
}

/* Invariant: The highest number a post of the item ended its key with, after this prefix, or 0. */
export function* lastPostSequenceSteps(q: Q, itemId: string, prefix: string): Steps<number> {
  const { sessionActivity } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: sessionActivity.sourceKey })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), postKeyed(q, prefix))),
  );
  return rows.reduce((last, row) => {
    const suffix = row.key.slice(row.key.indexOf(":") + 1 + prefix.length);
    return /^\d+$/.test(suffix) ? Math.max(last, Number(suffix)) : last;
  }, 0);
}

export function* sessionFinishedSteps(q: Q, itemId: string) {
  const { sessionActivity } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ about: sessionActivity.about })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), eq(sessionActivity.kind, "response"))),
  );
  return rows.some((row) => isFinal(row.about));
}

/* Why: The notice that leaves a session to finish is a thought. Older notices that were responses don't. */
const openedNotice = (q: Q) =>
  and(eq(q.t.sessionActivity.about, "opened"), eq(q.t.sessionActivity.kind, "thought"));

/* Invariant: Whether a response recorded now comes before the one that finishes the item's session. */
export function* interimResponseSteps(q: Q, itemId: string, about?: MessageAbout) {
  if (isFinal(about)) return false;
  const { sessionActivity } = q.t;
  const opened = yield* q.one(
    q.orm
      .select({ id: sessionActivity.id })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), openedNotice(q)))
      .limit(1),
  );
  return opened !== undefined && !(yield* sessionFinishedSteps(q, itemId));
}

export function* openedSessionsSteps(q: Q) {
  const { sessionActivity, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        sessionId: sessionActivity.sessionId,
        body: sessionActivity.body,
        openedAt: sessionActivity.createdAt,
      })
      .from(sessionActivity)
      .innerJoin(workItem, eq(workItem.id, sessionActivity.itemId))
      .where(
        and(
          openedNotice(q),
          isNull(workItem.sessionKey),
          isNotNull(workItem.issueProvider),
          notInArray(workItem.state, ["merged", "cancelled", "completed"]),
        ),
      ),
  );
  const waiting: OpenedSession[] = [];
  for (const row of rows) if (!(yield* sessionFinishedSteps(q, row.itemId))) waiting.push(row);
  return waiting;
}

const PULL_ACTIVITY_EVENTS = [
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
];

export function* lastPullActivityAtSteps(q: Q, itemId: string, pullNumber: number, since: number) {
  const { githubDelivery, pullComment, pullReview } = q.t;
  const comment = yield* q.one(
    q.orm
      .select({ at: max(pullComment.receivedAt) })
      .from(pullComment)
      .where(eq(pullComment.itemId, itemId)),
  );
  const review = yield* q.one(
    q.orm
      .select({ at: max(pullReview.receivedAt) })
      .from(pullReview)
      .where(eq(pullReview.itemId, itemId)),
  );
  const repository = yield* getWorkItemRepositorySteps(q, itemId);
  const name = repository ? repositoryIdOf(repository).toLowerCase() : null;
  const deliveries = yield* q.all(
    q.orm
      .select({ at: max(githubDelivery.receivedAt) })
      .from(githubDelivery)
      .where(
        and(
          name === null ? sql`false` : eq(githubDelivery.repository, name),
          eq(githubDelivery.pullNumber, pullNumber),
          gte(githubDelivery.receivedAt, since),
          inArray(githubDelivery.event, PULL_ACTIVITY_EVENTS),
        ),
      ),
  );
  const times = [comment?.at, review?.at, ...deliveries.map((row) => row.at)].flatMap((at) =>
    at == null ? [] : [Number(at)],
  );
  return times.length ? Math.max(...times) : null;
}
