import { isAtSql } from "./work-at";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  max,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { OVER, repositoryIdOf } from "../core";
import { type Q, type Steps } from "./db";
import { getWorkItemRepositorySteps } from "./repositories";
import type { MessageAbout } from "./session-activity";
import { itemTrackerSessionSteps } from "./tracker-session";

export type OpenedSession = {
  itemId: string;
  sessionId: string;
  body: string;
  openedAt: number;
};

const PULL_REQUEST_OPEN: readonly MessageAbout[] = ["ready", "opened", "announced"];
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

/* Invariant: Whether a response recorded now comes before the one that finishes the item's session. */
export function* interimResponseSteps(q: Q, itemId: string, about?: MessageAbout) {
  if (isFinal(about)) return false;
  // Why: The session goes on after an opened pull request, also when a stop before it had finished it once.
  if (about === "opened") return true;
  const { sessionActivity } = q.t;
  const opened = yield* q.one(
    q.orm
      .select({ id: sessionActivity.id })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), eq(sessionActivity.about, "opened")))
      .limit(1),
  );
  return opened !== undefined && !(yield* sessionFinishedSteps(q, itemId));
}

/* Invariant: Whether the work has a run that isn't over. A failed step that waits for Retry keeps it open. */
export function* flowOpenSteps(q: Q, itemId: string): Steps<boolean> {
  const { workflowRun: r } = q.t;
  const open = and(eq(r.itemId, itemId), isNull(r.endedAt));
  return (yield* q.one(q.orm.select({ id: r.id }).from(r).where(open).limit(1))) !== undefined;
}

const OF_THE_WORK = ["paws/implement", "paws/closeout", "paws/pull-request", "paws/merge"];

/* Invariant: Whether a step of the run is left that the end of the work doesn't end with it. */
function* stepsLeftSteps(q: Q, itemId: string): Steps<boolean> {
  const { workflowRun: r, workflowStep: s } = q.t;
  const step = sql`${r.definition}->'steps'->${s.name}`;
  const row = yield* q.one(
    q.orm
      .select({ name: s.name })
      .from(s)
      .innerJoin(r, eq(r.id, s.runId))
      .where(
        and(
          ...[eq(r.itemId, itemId), isNull(r.endedAt)],
          notInArray(s.state, ["done", "skipped"]),
          not(and(eq(s.state, "failed"), sql`coalesce(${step}->>'optional', '') = 'true'`)!),
          notInArray(sql<string>`${step}->>'use'`, OF_THE_WORK),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/* Why: How the work says that it is merged or completed. With `flow` that closes the session only when no step is left, and
 * otherwise `endSessionWithRunSteps` closes it. A session that an open pull request already closed stays closed. */
export function* endAnswerKindSteps(q: Q, itemId: string): Steps<"response" | "thought"> {
  if ((yield* itemTrackerSessionSteps(q, itemId)).sessionDone !== "flow") return "response";
  if (!(yield* stepsLeftSteps(q, itemId))) return "response";
  const { sessionActivity: a } = q.t;
  const last = yield* q.one(
    q.orm
      .select({ about: a.about })
      .from(a)
      .where(
        and(
          ...[eq(a.itemId, itemId), eq(a.kind, "response")],
          inArray(a.about, ["ready", "merged", "closed", "stopped"]),
        ),
      )
      .orderBy(desc(a.id))
      .limit(1),
  );
  return last?.about === "ready" ? "response" : "thought";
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
          eq(sessionActivity.about, "opened"),
          isNull(workItem.sessionKey),
          isNotNull(workItem.issueProvider),
          not(isAtSql(q, workItem, ...OVER)),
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
