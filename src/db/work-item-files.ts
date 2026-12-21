import { and, asc, eq, isNull, like, lt } from "drizzle-orm";
import type { Q, Steps } from "./db";

export const WORK_ITEM_FILE_DIRECTIONS = ["input", "output"] as const;
export type WorkItemFileDirection = (typeof WORK_ITEM_FILE_DIRECTIONS)[number];

export const WORK_ITEM_FILE_SOURCES = ["person", "agent", "source", "mcp"] as const;
export type WorkItemFileSource = (typeof WORK_ITEM_FILE_SOURCES)[number];

export type WorkItemFileRecord = {
  id: string;
  itemId: string;
  direction: WorkItemFileDirection;
  source: WorkItemFileSource;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  addedBy: string | null;
  grantId: string | null;
  runId: string | null;
  createdAt: number;
};

function recordOf(row: {
  id: string;
  itemId: string;
  direction: string;
  source: string;
  filename: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  addedBy: string | null;
  grantId: string | null;
  runId: string | null;
  createdAt: number;
}): WorkItemFileRecord {
  return {
    ...row,
    direction: row.direction as WorkItemFileDirection,
    source: row.source as WorkItemFileSource,
  };
}

/**
 * Records one file of a work item. The same name and content in the same direction is stored once:
 * the second call returns the first row and `created: false`, so its caller drops its own bytes.
 */
export function* insertWorkItemFileSteps(
  q: Q,
  row: WorkItemFileRecord,
): Steps<{ created: boolean; file: WorkItemFileRecord }> {
  const { workItemFile } = q.t;
  const inserted = yield* q.all(
    q.orm.insert(workItemFile).values(row).onConflictDoNothing().returning({ id: workItemFile.id }),
  );
  if (inserted.length > 0) return { created: true, file: row };
  const existing = yield* q.one(
    q.orm
      .select()
      .from(workItemFile)
      .where(
        and(
          eq(workItemFile.itemId, row.itemId),
          eq(workItemFile.direction, row.direction),
          eq(workItemFile.filename, row.filename),
          eq(workItemFile.sha256, row.sha256),
        ),
      ),
  );
  if (!existing) throw new Error("The work item file was not stored");
  return { created: false, file: recordOf(existing) };
}

/** The item's files, oldest first, of one direction or of both. */
export function* workItemFilesSteps(
  q: Q,
  itemId: string,
  direction?: WorkItemFileDirection,
): Steps<WorkItemFileRecord[]> {
  const { workItemFile } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(workItemFile)
      .where(
        direction === undefined
          ? eq(workItemFile.itemId, itemId)
          : and(eq(workItemFile.itemId, itemId), eq(workItemFile.direction, direction)),
      )
      .orderBy(asc(workItemFile.createdAt), asc(workItemFile.id)),
  );
  return rows.map(recordOf);
}

export function* getWorkItemFileSteps(q: Q, id: string): Steps<WorkItemFileRecord | null> {
  const { workItemFile } = q.t;
  const row = yield* q.one(q.orm.select().from(workItemFile).where(eq(workItemFile.id, id)));
  return row ? recordOf(row) : null;
}

export function* deleteWorkItemFileSteps(q: Q, id: string): Steps<void> {
  const { workItemFile } = q.t;
  yield* q.exec(q.orm.delete(workItemFile).where(eq(workItemFile.id, id)));
}

export function* deleteWorkItemFilesSteps(q: Q, itemId: string): Steps<string[]> {
  const { workItemFile } = q.t;
  const removed = yield* q.all(
    q.orm
      .delete(workItemFile)
      .where(eq(workItemFile.itemId, itemId))
      .returning({ id: workItemFile.id }),
  );
  return removed.map((row) => row.id);
}

export function* localWorkItemFilesSteps(q: Q): Steps<{ id: string; itemId: string }[]> {
  const { workItemFile: f, evidenceObject: o } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: f.id, itemId: f.itemId })
      .from(f)
      .leftJoin(o, eq(o.id, f.id))
      .where(isNull(o.id)),
  );
}

export function* orphanWorkItemFileObjectsSteps(
  q: Q,
  prefix: string,
  storedBefore: number,
): Steps<{ id: string; prefix: string; sizeBytes: number }[]> {
  const { workItemFile: f, evidenceObject: o } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: o.id, prefix: o.prefix, sizeBytes: o.sizeBytes })
      .from(o)
      .leftJoin(f, eq(f.id, o.id))
      .where(and(like(o.prefix, `${prefix}%`), lt(o.storedAt, storedBefore), isNull(f.id))),
  );
  return rows.filter((row) => row.prefix.startsWith(prefix));
}
