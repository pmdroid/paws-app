import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  max,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";
import { type Db, type Q } from "./db";
import { jsonField } from "./json-text";
import { sessionHasFinalResponseSteps } from "./outbox";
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
  generation: number;
  body: string;
  /** Runs whose Connections reads the body may carry, copied to the completion response; absent on rows saved before it. */
  readRunIds?: string[];
  openedAt: number;
  /** The session shows through a source plugin's mirror, not through the built-in Linear path. */
  mirrored?: true;
};

const OPENED_KEY = "post:pull-request-opened:";
const FINAL_KEY = /^(outbox|post):(pull-request-ready:|merged:|closed:|command:stop:)/;

/** Whether a source plugin's session already got the response that finishes it. */
export function* mirroredSessionFinishedSteps(q: Q, itemId: string) {
  const { sessionActivity } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: sessionActivity.sourceKey })
      .from(sessionActivity)
      .where(and(eq(sessionActivity.itemId, itemId), eq(sessionActivity.kind, "response"))),
  );
  return rows.some((row) => FINAL_KEY.test(row.key));
}

/** Whether a response recorded now comes before the one that finishes the item's session. */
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
  return opened !== undefined && !(yield* mirroredSessionFinishedSteps(q, itemId));
}

/** Source plugin work whose pull request is open and whose session waits for its finish. */
export function* openedMirroredSessionsSteps(q: Q) {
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
  for (const row of rows)
    if (!(yield* mirroredSessionFinishedSteps(q, row.itemId)))
      waiting.push({ ...row, generation: 0, mirrored: true });
  return waiting;
}

export function* openedSessionsSteps(q: Q) {
  const { outbox, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        sessionId: outbox.orderingKey,
        generation: outbox.deliveryGeneration,
        payload: outbox.payload,
        openedAt: outbox.createdAt,
      })
      .from(outbox)
      .innerJoin(workItem, eq(workItem.id, jsonField(outbox.payload, "itemId")))
      .where(
        and(
          eq(outbox.target, "linear"),
          like(outbox.idempotencyKey, "pull-request-opened:%"),
          ne(outbox.status, "dropped"),
          notInArray(workItem.state, ["merged", "cancelled", "completed"]),
        ),
      ),
  );
  return rows.flatMap(({ payload, sessionId, ...row }): OpenedSession[] => {
    const { body, readRunIds } = payload as { body?: unknown; readRunIds?: unknown };
    if (sessionId === null || typeof body !== "string") return [];
    const runs = Array.isArray(readRunIds)
      ? { readRunIds: readRunIds.filter((id): id is string => typeof id === "string") }
      : {};
    return [{ ...row, sessionId, body, ...runs }];
  });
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
  const name = repository ? `${repository.owner}/${repository.repo}`.toLowerCase() : null;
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

export function* sessionAwaitsFinishSteps(
  q: Q,
  sessionId: string,
  generation: number,
  rowId: number,
) {
  const { outbox } = q.t;
  const opened = yield* q.one(
    q.orm
      .select({ id: outbox.id })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, "linear"),
          eq(outbox.orderingKey, sessionId),
          eq(outbox.deliveryGeneration, generation),
          like(outbox.idempotencyKey, "pull-request-opened:%"),
          ne(outbox.status, "dropped"),
        ),
      )
      .limit(1),
  );
  return (
    opened !== undefined && !(yield* sessionHasFinalResponseSteps(q, sessionId, generation, rowId))
  );
}
