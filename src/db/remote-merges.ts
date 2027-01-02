import { isAtSql } from "./work-at";
import { linkCommitSteps } from "./work-commit";
import { and, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { JOB_KIND, hostAddress } from "../core";
import { type Q, type Db, type Steps } from "./db";
import { enqueueIssuePullUpdateSteps } from "./issue-source-updates";
import { jsonField } from "./json-text";

export type ConfirmedRemoteMerge = {
  itemId: string;
  repositoryOwner: string;
  repositoryName: string;
  pullNumber: number;
  pullUrl: string | null;
  mergeSha: string | null;
  confirmedAt: number;
};

export function* getConfirmedRemoteMergeSteps(q: Q, itemId: string) {
  const { remoteMergeFact } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        itemId: remoteMergeFact.itemId,
        repositoryOwner: remoteMergeFact.repositoryOwner,
        repositoryName: remoteMergeFact.repositoryName,
        pullNumber: remoteMergeFact.pullNumber,
        pullUrl: remoteMergeFact.pullUrl,
        mergeSha: remoteMergeFact.mergeSha,
        confirmedAt: remoteMergeFact.confirmedAt,
      })
      .from(remoteMergeFact)
      .where(eq(remoteMergeFact.itemId, itemId)),
  );
  return row ?? null;
}

export function* listConfirmedRemoteMergesSteps(q: Q, itemIds: readonly string[]) {
  const { remoteMergeFact } = q.t;
  const rows: ConfirmedRemoteMerge[] = yield* q.all(
    q.orm
      .select({
        itemId: remoteMergeFact.itemId,
        repositoryOwner: remoteMergeFact.repositoryOwner,
        repositoryName: remoteMergeFact.repositoryName,
        pullNumber: remoteMergeFact.pullNumber,
        pullUrl: remoteMergeFact.pullUrl,
        mergeSha: remoteMergeFact.mergeSha,
        confirmedAt: remoteMergeFact.confirmedAt,
      })
      .from(remoteMergeFact)
      .where(inArray(remoteMergeFact.itemId, [...itemIds])),
  );
  return new Map(rows.map((row) => [row.itemId, row]));
}

export function* lockWorkItemStateSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  return yield* q.one(
    q.orm
      .select({ state: workItem.state, cancelRequested: workItem.cancelRequested })
      .from(workItem)
      .where(eq(workItem.id, itemId))
      .for("update"),
  );
}

export function* listHandMergeCandidatesSteps(
  q: Q,
  limit: number,
  after: { asked: number; id: string } | null,
): Steps<{ id: string; asked: number }[]> {
  const { workItem, itemPullRequest: pr, workItemLinkedPull: linked, question } = q.t;
  const asked =
    sql<number>`coalesce(min(${question.createdAt}), ${Number.MAX_SAFE_INTEGER})`.mapWith(Number);
  const open = and(eq(question.status, "open"), isNull(question.cancelledAt));
  return yield* q.all(
    q.orm
      .select({ id: workItem.id, asked })
      .from(workItem)
      .leftJoin(question, and(eq(question.itemId, workItem.id), open))
      .where(
        and(
          isAtSql(q, workItem, "answer", "resume"),
          eq(workItem.cancelRequested, 0),
          eq(workItem.delivery, "merge"),
          or(
            inArray(workItem.id, q.orm.select({ id: pr.itemId }).from(pr)),
            inArray(
              workItem.id,
              q.orm.select({ id: linked.itemId }).from(linked).where(isNotNull(linked.number)),
            ),
          ),
          notInArray(
            workItem.id,
            q.orm.select({ id: q.t.remoteMergeFact.itemId }).from(q.t.remoteMergeFact),
          ),
        ),
      )
      .groupBy(workItem.id)
      .having(after ? sql`(${asked}, ${workItem.id}) > (${after.asked}, ${after.id})` : undefined)
      .orderBy(asked, workItem.id)
      .limit(limit),
  );
}

export async function getConfirmedRemoteMerge(
  store: Db,
  itemId: string,
): Promise<ConfirmedRemoteMerge | null> {
  return store.run((q) => getConfirmedRemoteMergeSteps(q, itemId));
}

export function* listConfirmedMergeShasSteps(q: Q, itemIds: readonly string[]) {
  const { remoteMergeFact } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: remoteMergeFact.itemId, mergeSha: remoteMergeFact.mergeSha })
      .from(remoteMergeFact)
      .where(inArray(remoteMergeFact.itemId, [...itemIds])),
  );
  return new Map(rows.map((row) => [row.itemId, row.mergeSha]));
}

export function* recordConfirmedRemoteMergeSteps(q: Q, input: ConfirmedRemoteMerge) {
  const { remoteMergeFact } = q.t;
  yield* q.exec(
    q.orm
      .insert(remoteMergeFact)
      .values({
        itemId: input.itemId,
        repositoryOwner: input.repositoryOwner,
        repositoryName: input.repositoryName,
        pullNumber: input.pullNumber,
        pullUrl: input.pullUrl,
        mergeSha: input.mergeSha,
        confirmedAt: input.confirmedAt,
      })
      .onConflictDoUpdate({
        target: remoteMergeFact.itemId,
        set: { mergeSha: input.mergeSha },
        setWhere: and(
          isNull(remoteMergeFact.mergeSha),
          eq(remoteMergeFact.repositoryOwner, input.repositoryOwner),
          eq(remoteMergeFact.repositoryName, input.repositoryName),
          eq(remoteMergeFact.pullNumber, input.pullNumber),
        ),
      }),
  );
  const saved = yield* getConfirmedRemoteMergeSteps(q, input.itemId);
  if (
    saved === null ||
    saved.repositoryOwner !== input.repositoryOwner ||
    saved.repositoryName !== input.repositoryName ||
    saved.pullNumber !== input.pullNumber ||
    (input.mergeSha !== null && saved.mergeSha !== input.mergeSha)
  )
    throw new Error("The confirmed remote merge conflicts with its saved task history.");
  if (saved.mergeSha)
    yield* linkCommitSteps(q, input.itemId, saved.mergeSha, "merged", saved.confirmedAt);
  const repository = `${saved.repositoryOwner}/${saved.repositoryName}`;
  const number = saved.pullNumber;
  const url = saved.pullUrl ?? hostAddress("change", { repository, number });
  if (url)
    yield* enqueueIssuePullUpdateSteps(q, {
      itemId: input.itemId,
      repository,
      number,
      url,
      state: "merged",
      now: saved.confirmedAt,
    });
  return saved;
}

export async function recordConfirmedRemoteMerge(
  store: Db,
  input: ConfirmedRemoteMerge,
): Promise<ConfirmedRemoteMerge> {
  return store.transaction((q) => recordConfirmedRemoteMergeSteps(q, input));
}

export function* mergeStopRequestedSteps(q: Q, itemId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.command),
          inArray(job.status, ["pending", "running"]),
          eq(jsonField(job.payload, "itemId"), itemId),
          inArray(jsonField(job.payload, "type"), ["stop", "cancel"]),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
