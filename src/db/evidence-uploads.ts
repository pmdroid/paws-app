import { and, eq, inArray } from "drizzle-orm";
import { JOB_KIND, ulid } from "../core";
import { type Q, type Steps } from "./db";
import { enqueueJobSteps } from "./jobs";
import type { evidenceUpload } from "./schema-pg";

export type EvidenceUploadState =
  | "waiting"
  | "sending"
  | "confirmed"
  | "failed"
  | "unsupported"
  | "uncertain";
export type EvidenceUpload = Omit<typeof evidenceUpload.$inferSelect, "state"> & {
  state: EvidenceUploadState;
};
export type EvidenceUploadResult =
  | { state: "confirmed"; url: string; hostId?: string }
  | { state: "failed" | "unsupported" | "uncertain"; error: string };
export type EvidenceUploadTry = { uploadId: string; attempt: number };

const LOST = "The upload broke off, and the code host can't tell whether it has the file.";

/* Invariant: One job per attempt. A repeated job never starts the same attempt again. The payload
 * names no `itemId`: that would drop the job once the item moves on, and count it as live work.
 */
function* enqueueEvidenceUploadSteps(q: Q, row: EvidenceUpload, now: number) {
  const attempt = row.attempts + 1;
  yield* enqueueJobSteps(q, {
    queue: JOB_KIND.evidenceUpload,
    payload: { uploadId: row.id, attempt },
    jobKey: `evidence-upload:${row.id}:${attempt}`,
    now,
  });
}

export function* addEvidenceUploadsSteps(
  q: Q,
  input: {
    itemId: string;
    destination: string;
    pullRequest: number;
    files: readonly { id: string; sha256: string }[];
    now: number;
  },
): Steps<void> {
  const { files, now, ...pull } = input;
  if (!files.length) return;
  const added = yield* q.all(
    q.orm
      .insert(q.t.evidenceUpload)
      .values(
        files.map(({ id, sha256 }) => ({
          ...pull,
          id: ulid(now),
          evidenceId: id,
          sha256,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing()
      .returning(),
  );
  for (const row of added as EvidenceUpload[]) yield* enqueueEvidenceUploadSteps(q, row, now);
}

export function* getEvidenceUploadSteps(q: Q, id: string) {
  const { evidenceUpload } = q.t;
  const row = yield* q.one(q.orm.select().from(evidenceUpload).where(eq(evidenceUpload.id, id)));
  return (row ?? null) as EvidenceUpload | null;
}

export function* listEvidenceUploadsSteps(q: Q, itemIds: readonly string[]) {
  if (!itemIds.length) return [];
  const { evidenceUpload } = q.t;
  return (yield* q.all(
    q.orm
      .select()
      .from(evidenceUpload)
      .where(inArray(evidenceUpload.itemId, [...itemIds]))
      .orderBy(evidenceUpload.createdAt, evidenceUpload.id),
  )) as EvidenceUpload[];
}

function* moveEvidenceUploadSteps(
  q: Q,
  from: { id: string; state?: EvidenceUploadState; attempts?: number },
  set: Partial<EvidenceUpload>,
) {
  const { evidenceUpload } = q.t;
  const row = yield* q.one(
    q.orm
      .update(evidenceUpload)
      .set(set)
      .where(
        and(
          eq(evidenceUpload.id, from.id),
          from.state && eq(evidenceUpload.state, from.state),
          from.attempts === undefined ? undefined : eq(evidenceUpload.attempts, from.attempts),
        ),
      )
      .returning(),
  );
  return (row ?? null) as EvidenceUpload | null;
}

/* Invariant: Saved before the host is called. True means that this caller, and no other, may send the file. */
export function* startEvidenceUploadSteps(
  q: Q,
  { uploadId: id, attempt }: EvidenceUploadTry,
  now: number,
): Steps<boolean> {
  const started = yield* moveEvidenceUploadSteps(
    q,
    { id, state: "waiting", attempts: attempt - 1 },
    { state: "sending", attempts: attempt, updatedAt: now },
  );
  return started !== null;
}

/* Why: The process that sent the file is gone. Nobody knows whether the host took it. */
export function* loseEvidenceUploadSteps(
  q: Q,
  { uploadId: id, attempt }: EvidenceUploadTry,
  now: number,
): Steps<void> {
  yield* moveEvidenceUploadSteps(
    q,
    { id, state: "sending", attempts: attempt },
    { state: "uncertain", error: LOST, updatedAt: now },
  );
}

export function* finishEvidenceUploadSteps(
  q: Q,
  { uploadId: id, attempt }: EvidenceUploadTry,
  result: EvidenceUploadResult,
  now: number,
): Steps<void> {
  yield* moveEvidenceUploadSteps(
    q,
    { id, attempts: attempt },
    { url: null, hostId: null, error: null, ...result, updatedAt: now },
  );
}

export function* retryEvidenceUploadSteps(q: Q, id: string, now: number): Steps<boolean> {
  const row = yield* moveEvidenceUploadSteps(
    q,
    { id, state: "failed" },
    { state: "waiting", error: null, updatedAt: now },
  );
  if (row) yield* enqueueEvidenceUploadSteps(q, row, now);
  return row !== null;
}
