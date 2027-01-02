import { storedRow } from "./stored-row";
import type { IssueSplitStatus } from "../core";
import { and, asc, count, desc, eq, isNull } from "drizzle-orm";
import type { WorkItemRecord } from "./items";
import {
  LINEAR_PROVIDER,
  validateSubIssueDrafts,
  type FiledSubIssue,
  type SubIssueDraft,
} from "../core";
import type { Q, Steps } from "./db";
import { outboxKeyExistsSteps } from "./outbox";
import { jsonText } from "./json-text";

export type { IssueSplitStatus };

export type IssueSplit = {
  id: string;
  itemId: string;
  workspaceId: string | null;
  parentIssueId: string;
  parentIdentifier: string;
  repository: string | null;
  drafts: SubIssueDraft[];
  questionId: string | null;
  status: IssueSplitStatus;
  decidedBy: string | null;
  createdAt: number;
  filedAt: number | null;
  closedAt: number | null;
};

export type IssueSplitPart = FiledSubIssue & { position: number; mergedAt: number | null };

type NewIssueSplit = Omit<IssueSplit, "decidedBy" | "filedAt" | "closedAt" | "drafts"> & {
  drafts: readonly SubIssueDraft[];
};

export function* insertIssueSplitSteps(q: Q, input: NewIssueSplit): Steps<IssueSplit> {
  yield* q.exec(
    q.orm.insert(q.t.issueSplit).values({
      ...input,
      drafts: validateSubIssueDrafts(input.drafts),
    }),
  );
  return (yield* getIssueSplitSteps(q, input.id))!;
}

function selectSplits(q: Q) {
  const table = q.t.issueSplit;
  return q.orm
    .select({
      id: table.id,
      itemId: table.itemId,
      workspaceId: table.workspaceId,
      parentIssueId: table.parentIssueId,
      parentIdentifier: table.parentIdentifier,
      repository: table.repository,
      drafts: jsonText(table.drafts),
      questionId: table.questionId,
      status: table.status,
      decidedBy: table.decidedBy,
      createdAt: table.createdAt,
      filedAt: table.filedAt,
      closedAt: table.closedAt,
    })
    .from(table);
}

type SplitRow = Omit<IssueSplit, "drafts"> & { drafts: string };

function splitOf(q: Q, row: SplitRow | undefined): IssueSplit | null {
  return row === undefined
    ? null
    : {
        ...storedRow(q.t.issueSplit, row, row.id, ["status"]),
        drafts: validateSubIssueDrafts(JSON.parse(row.drafts)),
      };
}

export function* getIssueSplitSteps(q: Q, id: string): Steps<IssueSplit | null> {
  return splitOf(q, yield* q.one(selectSplits(q).where(eq(q.t.issueSplit.id, id))));
}

export function* issueSplitForQuestionSteps(q: Q, questionId: string): Steps<IssueSplit | null> {
  return splitOf(q, yield* q.one(selectSplits(q).where(eq(q.t.issueSplit.questionId, questionId))));
}

export function* itemIssueSplitsSteps(q: Q, itemId: string): Steps<IssueSplit[]> {
  const table = q.t.issueSplit;
  const rows = yield* q.all(
    selectSplits(q).where(eq(table.itemId, itemId)).orderBy(asc(table.createdAt), asc(table.id)),
  );
  return rows.flatMap((row) => {
    const split = splitOf(q, row);
    return split === null ? [] : [split];
  });
}

export function* unfiledAutoSplitSteps(q: Q, itemId: string): Steps<IssueSplit | null> {
  const table = q.t.issueSplit;
  const rows = yield* q.all(
    selectSplits(q)
      .where(and(eq(table.itemId, itemId), eq(table.status, "auto"), isNull(table.filedAt)))
      .orderBy(desc(table.createdAt), desc(table.id)),
  );
  // Invariant: A queued tracker operation owns reconciliation. A text-only reply is final.
  for (const row of rows) {
    if (yield* outboxKeyExistsSteps(q, `split:${row.id}`)) continue;
    if (yield* outboxKeyExistsSteps(q, `split-filed:${row.id}`)) continue;
    return splitOf(q, row);
  }
  return null;
}

export function* decideIssueSplitSteps(
  q: Q,
  id: string,
  status: IssueSplitStatus,
  decidedBy: string | null,
): Steps<void> {
  const table = q.t.issueSplit;
  yield* q.exec(q.orm.update(table).set({ status, decidedBy }).where(eq(table.id, id)));
}

/* Why: A split that could not start goes back to the person, who answers a new question about it. */
export function* askIssueSplitAgainSteps(q: Q, id: string, questionId: string): Steps<void> {
  const table = q.t.issueSplit;
  const asked = { status: "asked", questionId, decidedBy: null } as const;
  yield* q.exec(q.orm.update(table).set(asked).where(eq(table.id, id)));
}

export function* approvedSplitCountSteps(q: Q, workspaceId: string | null): Steps<number> {
  if (workspaceId === null) return 0;
  const table = q.t.issueSplit;
  const row = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.status, "approved"))),
  );
  return Number(row?.n ?? 0);
}

export function* recordSplitFiledSteps(
  q: Q,
  id: string,
  filed: readonly FiledSubIssue[],
  now: number,
): Steps<void> {
  for (const [position, issue] of filed.entries()) {
    yield* q.exec(
      q.orm
        .insert(q.t.issueSplitPart)
        .values({
          issueId: issue.id,
          splitId: id,
          identifier: issue.identifier,
          url: issue.url,
          position,
        })
        .onConflictDoNothing(),
    );
  }
  const table = q.t.issueSplit;
  yield* q.exec(
    q.orm
      .update(table)
      .set({ filedAt: now })
      .where(and(eq(table.id, id), isNull(table.filedAt))),
  );
}

export function* splitPartIdForWorkSteps(q: Q, item: WorkItemRecord): Steps<string | null> {
  if (yield* splitPartOfIssueSteps(q, item.id)) return item.id;
  if (item.linearIssueId)
    return (yield* splitPartOfIssueSteps(q, item.linearIssueId)) ? item.linearIssueId : null;
  if (item.issue?.provider !== LINEAR_PROVIDER) return null;
  const { workStart, issueSplit, issueSplitPart, workItem } = q.t;
  // Security: An imported issue can satisfy only an earlier Linear split in the same workspace.
  const part = yield* q.one(
    q.orm
      .select({ id: issueSplitPart.issueId })
      .from(issueSplitPart)
      .innerJoin(issueSplit, eq(issueSplit.id, issueSplitPart.splitId))
      .innerJoin(workItem, eq(workItem.id, issueSplit.itemId))
      .innerJoin(workStart, eq(workStart.workspaceId, issueSplit.workspaceId))
      .where(
        and(
          eq(workStart.itemId, item.id),
          eq(issueSplitPart.issueId, item.issue.externalId),
          eq(workItem.linearIssueId, issueSplit.parentIssueId),
        ),
      ),
  );
  return part?.id ?? null;
}

function* splitPartOfIssueSteps(q: Q, issueId: string): Steps<boolean> {
  const table = q.t.issueSplitPart;
  return (
    (yield* q.one(
      q.orm.select({ id: table.issueId }).from(table).where(eq(table.issueId, issueId)),
    )) !== undefined
  );
}

export function* splitOfPartSteps(
  q: Q,
  issueId: string,
): Steps<{ split: IssueSplit; position: number } | null> {
  const table = q.t.issueSplitPart;
  const part = yield* q.one(
    q.orm
      .select({ splitId: table.splitId, position: table.position })
      .from(table)
      .where(eq(table.issueId, issueId)),
  );
  if (part === undefined) return null;
  const split = yield* getIssueSplitSteps(q, part.splitId);
  return split === null ? null : { split, position: part.position };
}

export function* splitPartsSteps(q: Q, splitId: string): Steps<IssueSplitPart[]> {
  const table = q.t.issueSplitPart;
  const rows = yield* q.all(
    q.orm.select().from(table).where(eq(table.splitId, splitId)).orderBy(asc(table.position)),
  );
  return rows.map((row) => ({
    id: row.issueId,
    identifier: row.identifier,
    url: row.url,
    position: row.position,
    mergedAt: row.mergedAt,
  }));
}

export function* closeMergedSplitSteps(
  q: Q,
  issueId: string,
  now: number,
): Steps<{ split: IssueSplit; parts: IssueSplitPart[] } | null> {
  const part = q.t.issueSplitPart;
  const found = yield* q.one(
    q.orm.select({ splitId: part.splitId }).from(part).where(eq(part.issueId, issueId)),
  );
  if (found === undefined) return null;
  // Invariant: Serialize closure across concurrent merges of this split's children: each merge updates its own part, and locking the split row before reading the parts makes the last one see them all.
  yield* q.one(
    q.orm
      .select({ id: q.t.issueSplit.id })
      .from(q.t.issueSplit)
      .where(eq(q.t.issueSplit.id, found.splitId))
      .for("update"),
  );
  yield* q.exec(
    q.orm
      .update(part)
      .set({ mergedAt: now })
      .where(and(eq(part.issueId, issueId), isNull(part.mergedAt))),
  );
  const split = yield* getIssueSplitSteps(q, found.splitId);
  const parts = yield* splitPartsSteps(q, found.splitId);
  if (
    split === null ||
    split.closedAt !== null ||
    parts.length !== split.drafts.length ||
    parts.some((entry) => entry.mergedAt === null)
  )
    return null;
  const table = q.t.issueSplit;
  yield* q.exec(q.orm.update(table).set({ closedAt: now }).where(eq(table.id, split.id)));
  return { split, parts };
}
