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
import { type Db, type Q, type Steps } from "./db";
import { getWorkItemRepositorySteps } from "./repositories";
import { readSettingSteps, updateSettingSteps } from "./settings";

export const SESSION_DONE = ["pull_request", "ci_green", "settled"] as const;
export type SessionDone = (typeof SESSION_DONE)[number];
export type SessionDoneSettings = { sessionDone: SessionDone; sessionQuietMinutes: number };

export const SESSION_DONE_KEY = "linear.session_done";
export const DEFAULT_SESSION_DONE: SessionDoneSettings = {
  sessionDone: "pull_request",
  sessionQuietMinutes: 10,
};

export function parseSessionDone(
  value: Partial<Record<keyof SessionDoneSettings, unknown>>,
  current: SessionDoneSettings = DEFAULT_SESSION_DONE,
): SessionDoneSettings {
  const done = value.sessionDone === undefined ? current.sessionDone : value.sessionDone;
  const quiet =
    value.sessionQuietMinutes === undefined
      ? current.sessionQuietMinutes
      : value.sessionQuietMinutes;
  if (!SESSION_DONE.includes(done as SessionDone))
    throw new Error(`sessionDone must be ${SESSION_DONE.join(", ")}`);
  if (typeof quiet !== "number" || !Number.isInteger(quiet) || quiet < 1 || quiet > 120)
    throw new Error("sessionQuietMinutes must be a whole number from 1 to 120");
  return { sessionDone: done as SessionDone, sessionQuietMinutes: quiet };
}

export async function readSessionDone(store: Db): Promise<SessionDoneSettings> {
  const stored = await store.run((q) => readSettingSteps(q, SESSION_DONE_KEY));
  try {
    return stored === null ? DEFAULT_SESSION_DONE : parseSessionDone(JSON.parse(stored));
  } catch {
    return DEFAULT_SESSION_DONE;
  }
}

export async function saveSessionDone(store: Db, settings: SessionDoneSettings): Promise<void> {
  await store.transaction((q) =>
    updateSettingSteps(q, SESSION_DONE_KEY, () => JSON.stringify(settings)),
  );
}

export type OpenedSession = {
  itemId: string;
  sessionId: string;
  body: string;
  openedAt: number;
};

const PULL_REQUEST_OPEN = ["pull-request-ready:", "pull-request-opened:"] as const;
const ENDED = ["merged:", "closed:", "fail:", "cap:", "command:stop:"] as const;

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
  prefixes: readonly string[],
): Steps<boolean> {
  const { sessionActivity } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: sessionActivity.id })
      .from(sessionActivity)
      .where(
        and(
          eq(sessionActivity.sessionId, sessionId),
          or(...prefixes.map((prefix) => postKeyed(q, prefix))),
        ),
      )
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
  const latest = (prefixes: readonly string[]) =>
    q.one(
      q.orm
        .select({ id: max(sessionActivity.id) })
        .from(sessionActivity)
        .where(
          and(
            eq(sessionActivity.itemId, itemId),
            or(...prefixes.map((prefix) => postKeyed(q, prefix))),
          ),
        ),
    );
  const opened = (yield* latest(PULL_REQUEST_OPEN))?.id ?? null;
  if (opened === null) return false;
  const ended = (yield* latest(ENDED))?.id ?? null;
  return ended === null || ended < opened;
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

const OPENED_KEY = "post:pull-request-opened:";
const FINAL_KEY = /^(outbox|post):(pull-request-ready:|merged:|closed:|command:stop:)/;

export function* sessionFinishedSteps(q: Q, itemId: string) {
  const { sessionActivity } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: sessionActivity.sourceKey })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), eq(sessionActivity.kind, "response"))),
  );
  return rows.some((row) => FINAL_KEY.test(row.key));
}

/* Invariant: Whether a response recorded now comes before the one that finishes the item's session. */
export function* interimResponseSteps(q: Q, itemId: string, sourceKey: string) {
  if (FINAL_KEY.test(sourceKey)) return false;
  const { sessionActivity } = q.t;
  const opened = yield* q.one(
    q.orm
      .select({ id: sessionActivity.id })
      .from(sessionActivity)
      .where(
        and(eq(sessionActivity.itemId, itemId), like(sessionActivity.sourceKey, `${OPENED_KEY}%`)),
      )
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
          like(sessionActivity.sourceKey, `${OPENED_KEY}%`),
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
