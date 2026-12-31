import { and, eq, gt, inArray, isNull, like, ne, notExists, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Q, Steps } from "./db";
import { getEvidenceSteps, type StoredEvidence } from "./evidence";
import { readSetting, readSettingSteps, updateSetting } from "./settings";

const DELETE_UPLOADED_EVIDENCE_KEY = "evidence.delete_uploaded_copies";

export type UploadedCopy = {
  id: string;
  itemId: string;
  destination: string;
  pullRequest: number;
};

export async function deletesUploadedEvidence(store: Db): Promise<boolean> {
  return (await readSetting(store, DELETE_UPLOADED_EVIDENCE_KEY)) === "true";
}

export async function saveDeletesUploadedEvidence(store: Db, on: boolean, now: number) {
  await updateSetting(store, DELETE_UPLOADED_EVIDENCE_KEY, () => String(on), now);
}

/* Invariant: Copies that Paws may delete once the pull request is merged or closed: the work has
 * ended, its current pull request has confirmed exactly this file, no other upload of it is open,
 * and no other file in Paws uses the same stored content.
 */
export function* uploadedCopiesSteps(
  q: Q,
  { after = "", ids, limit }: { after?: string; ids?: readonly string[]; limit: number },
): Steps<UploadedCopy[]> {
  const { evidence: e, workItem: w, workItemLinkedPull: linked, itemPullRequest: pull } = q.t;
  const { evidenceUpload: u, evidenceObject: o, workItemFile } = q.t;
  const open = alias(u, "open_upload");
  const own = alias(o, "own_object");
  const other = alias(o, "other_object");
  const one = { one: sql`1` };
  return yield* q.all(
    q.orm
      .select({
        id: e.id,
        itemId: e.itemId,
        destination: u.destination,
        pullRequest: u.pullRequest,
      })
      .from(e)
      .innerJoin(w, eq(w.id, e.itemId))
      .leftJoin(linked, eq(linked.itemId, e.itemId))
      .leftJoin(pull, eq(pull.itemId, e.itemId))
      .innerJoin(
        u,
        and(
          eq(u.evidenceId, e.id),
          eq(u.sha256, e.sha256),
          eq(u.state, "confirmed"),
          like(u.url, "http%://%"),
          eq(u.pullRequest, sql`COALESCE(${linked.number}, ${pull.pullNumber})`),
        ),
      )
      .where(
        and(
          isNull(e.copyDeletedAt),
          inArray(w.state, [...TERMINAL_WORK_ITEM_STATES]),
          gt(e.id, after),
          ids && inArray(e.id, [...ids]),
          notExists(
            q.orm
              .select(one)
              .from(open)
              .where(and(eq(open.evidenceId, e.id), inArray(open.state, ["waiting", "sending"]))),
          ),
          notExists(q.orm.select(one).from(workItemFile).where(eq(workItemFile.id, e.id))),
          notExists(
            q.orm
              .select(one)
              .from(own)
              .innerJoin(other, and(eq(other.prefix, own.prefix), ne(other.id, own.id)))
              .where(eq(own.id, e.id)),
          ),
        ),
      )
      .orderBy(e.id)
      .limit(limit),
  );
}

export function* lockUploadedCopySteps(q: Q, copy: UploadedCopy): Steps<boolean> {
  const { evidence: e } = q.t;
  yield* q.one(q.orm.select({ id: e.id }).from(e).where(eq(e.id, copy.id)).for("update"));
  if ((yield* readSettingSteps(q, DELETE_UPLOADED_EVIDENCE_KEY)) !== "true") return false;
  return (yield* uploadedCopiesSteps(q, { ids: [copy.id], limit: 10 })).some(
    (row) => row.destination === copy.destination && row.pullRequest === copy.pullRequest,
  );
}

export function* recordCopyDeletedSteps(q: Q, id: string, now: number): Steps<void> {
  const { evidence: e } = q.t;
  yield* q.exec(q.orm.update(e).set({ copyDeletedAt: now }).where(eq(e.id, id)));
}

/* Why: Where a person still finds a file that Paws deleted. */
export function* uploadedEvidenceUrlSteps(q: Q, evidenceId: string): Steps<string | null> {
  const { evidenceUpload: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ url: u.url })
      .from(u)
      .where(and(eq(u.evidenceId, evidenceId), eq(u.state, "confirmed"), like(u.url, "http%://%")))
      .orderBy(sql`${u.updatedAt} DESC`, sql`${u.id} DESC`)
      .limit(1),
  );
  return row?.url ?? null;
}

/* Why: Work that needs the file itself must not use one that Paws deleted. */
export function* getKeptEvidenceSteps(q: Q, id: string): Steps<StoredEvidence | null> {
  const row = yield* getEvidenceSteps(q, id);
  return row?.copyDeletedAt ? null : row;
}

export async function keptEvidence(store: Db, id: string): Promise<StoredEvidence | null> {
  return store.run((q) => getKeptEvidenceSteps(q, id));
}
