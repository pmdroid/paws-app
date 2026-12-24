import { journalCaught } from "../journal";
import { LINEAR_PROVIDER } from "../core";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import { jsonText } from "./json-text";
import { getLinearConversationSourceSteps } from "./linear-session-url";

export type VisualReviewRecord = {
  questionId: string;
  checkId: string;
  evidenceIds: string[];
  createdAt: number;
  outcome: "accepted" | "changes_requested" | "stale" | null;
  answeredBy: string | null;
  answeredAt: number | null;
  feedback: string | null;
  headCommit: string | null;
  /** Files that carried an earlier approval over. `approvedBy` is the approver's name when known. */
  carried: VisualReviewCarriedFile[];
};

export type VisualReviewCarriedFile = {
  evidenceId: string;
  fromEvidenceId: string;
  /** Question id of the review a person accepted. */
  approvalId: string;
  approvedBy: string;
  approvedAt: number;
  match: "identical" | "similar";
};

export function* listVisualReviewsSteps(q: Q, itemId: string): Steps<VisualReviewRecord[]> {
  return (yield* listVisualReviewsForItemsSteps(q, [itemId])).get(itemId) ?? [];
}

export function* listVisualReviewsForItemsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, VisualReviewRecord[]>> {
  const { visualReview, workspaceUser } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: visualReview.itemId,
        questionId: visualReview.questionId,
        checkId: visualReview.checkId,
        evidenceIds: jsonText(visualReview.evidenceIds),
        createdAt: visualReview.createdAt,
        outcome: visualReview.outcome,
        answeredBy: sql<string | null>`COALESCE(${workspaceUser.name}, ${visualReview.answeredBy})`,
        answeredAt: visualReview.answeredAt,
        feedback: visualReview.feedback,
        headCommit: visualReview.headCommit,
        carried: jsonText(visualReview.carried),
      })
      .from(visualReview)
      .leftJoin(workspaceUser, eq(workspaceUser.linearUserId, visualReview.answeredBy))
      .where(and(inArray(visualReview.itemId, [...itemIds]), eq(visualReview.kind, "review")))
      // Reviews created in the same millisecond keep question id order, the table's key.
      .orderBy(asc(visualReview.createdAt), asc(visualReview.questionId)),
  );
  const reviews = new Map<string, VisualReviewRecord[]>();
  for (const { itemId, ...row } of rows) {
    const list = reviews.get(itemId) ?? [];
    list.push({
      ...row,
      outcome: row.outcome as VisualReviewRecord["outcome"],
      evidenceIds: JSON.parse(row.evidenceIds) as string[],
      carried: yield* carriedFilesSteps(q, row.carried),
    });
    reviews.set(itemId, list);
  }
  return reviews;
}

export async function listVisualReviews(store: Db, itemId: string): Promise<VisualReviewRecord[]> {
  return store.run((q) => listVisualReviewsSteps(q, itemId));
}

function* carriedFilesSteps(q: Q, value: string | null) {
  if (!value) return [];
  const { workspaceUser } = q.t;
  const files: VisualReviewCarriedFile[] = [];
  for (const entry of JSON.parse(value) as VisualReviewCarriedFile[]) {
    const user = yield* q.one(
      q.orm
        .select({ name: workspaceUser.name })
        .from(workspaceUser)
        .where(and(eq(workspaceUser.linearUserId, entry.approvedBy), ne(workspaceUser.name, ""))),
    );
    files.push({ ...entry, approvedBy: user?.name ?? entry.approvedBy });
  }
  return files;
}

type LinearOrigin = {
  issue: { provider: string; url?: string } | null;
  linearIssueId: string | null;
  linearIdentifier: string | null;
};

/**
 * Whether the item came from a Linear issue. Work that has no issue, or whose issue is in another
 * system, has no Linear conversation to link to.
 */
export function itemFromLinear(item: LinearOrigin): boolean {
  return (
    item.linearIssueId !== null ||
    item.linearIdentifier !== null ||
    item.issue?.provider === LINEAR_PROVIDER
  );
}

/**
 * The item's Linear conversation: its session's stored Linear address, else its issue's address.
 * `null` for work that did not come from Linear.
 */
export async function linearConversationUrlAsync(
  store: Db,
  item: LinearOrigin & { sessionKey: string | null; key: string },
): Promise<string | null> {
  if (!itemFromLinear(item)) return null;
  const sessionId = item.sessionKey;
  const source =
    sessionId === null
      ? null
      : await store.run((q) => getLinearConversationSourceSteps(q, sessionId));
  return linearConversationUrl(source ?? item.issue?.url ?? null, item.key);
}

export function linearConversationUrl(source: string | null, identifier: string): string {
  if (source !== null) {
    try {
      const url = new URL(source);
      if (url.origin === "https://linear.app" && !url.username && !url.password) return url.href;
    } catch (caughtError1) {
      journalCaught(caughtError1, "visual-reviews.linearConversationUrlAsync", null);
    }
  }
  return `https://linear.app/issue/${encodeURIComponent(identifier)}`;
}

export type VisualReviewMark = {
  id: string;
  questionId: string;
  evidenceId: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
};

function markColumns(q: Q) {
  const { visualReviewMark } = q.t;
  return {
    id: visualReviewMark.id,
    questionId: visualReviewMark.questionId,
    evidenceId: visualReviewMark.evidenceId,
    sizeBytes: visualReviewMark.sizeBytes,
    sha256: visualReviewMark.sha256,
    createdAt: visualReviewMark.createdAt,
  };
}

export function* saveVisualReviewMarksSteps(q: Q, marks: readonly VisualReviewMark[]) {
  for (const mark of marks) yield* q.exec(q.orm.insert(q.t.visualReviewMark).values(mark));
}

export async function saveVisualReviewMarks(
  store: Db,
  marks: readonly VisualReviewMark[],
): Promise<void> {
  await store.run((q) => saveVisualReviewMarksSteps(q, marks));
}

export function* listVisualReviewMarksSteps(q: Q, questionId: string) {
  return (yield* listVisualReviewMarksForQuestionsSteps(q, [questionId])).get(questionId) ?? [];
}

export function* listVisualReviewMarksForQuestionsSteps(q: Q, questionIds: readonly string[]) {
  const { visualReviewMark } = q.t;
  const marks: VisualReviewMark[] = yield* q.all(
    q.orm
      .select(markColumns(q))
      .from(visualReviewMark)
      .where(inArray(visualReviewMark.questionId, [...questionIds]))
      // Marks of the same millisecond keep id order: ids are ULIDs.
      .orderBy(asc(visualReviewMark.createdAt), asc(visualReviewMark.id)),
  );
  return Map.groupBy(marks, (mark) => mark.questionId);
}

export async function listVisualReviewMarks(
  store: Db,
  questionId: string,
): Promise<VisualReviewMark[]> {
  return store.run((q) => listVisualReviewMarksSteps(q, questionId));
}

export function* getVisualReviewMarkSteps(q: Q, id: string) {
  const { visualReview, visualReviewMark } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ ...markColumns(q), itemId: visualReview.itemId })
      .from(visualReviewMark)
      .innerJoin(visualReview, eq(visualReview.questionId, visualReviewMark.questionId))
      .where(eq(visualReviewMark.id, id)),
  );
  return row ?? null;
}

export function* openVisualReviewFilesSteps(q: Q, questionId: string) {
  const { question, visualReview } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        itemId: visualReview.itemId,
        checkId: visualReview.checkId,
        evidenceIds: jsonText(visualReview.evidenceIds),
        carried: jsonText(visualReview.carried),
        headCommit: visualReview.headCommit,
      })
      .from(visualReview)
      .innerJoin(question, eq(question.id, visualReview.questionId))
      .where(
        and(
          eq(visualReview.questionId, questionId),
          eq(question.itemId, visualReview.itemId),
          eq(visualReview.kind, "review"),
          isNull(visualReview.outcome),
          eq(question.status, "open"),
          isNull(question.cancelledAt),
        ),
      ),
  );
  if (row === undefined) return null;
  // Screens that carried an approval over were not asked about.
  const carried = new Set(
    (JSON.parse(row.carried ?? "[]") as { evidenceId: string }[]).map((entry) => entry.evidenceId),
  );
  return {
    itemId: row.itemId,
    checkId: row.checkId,
    headCommit: row.headCommit,
    evidenceIds: (JSON.parse(row.evidenceIds) as string[]).filter((id) => !carried.has(id)),
  };
}

export async function openVisualReviewFiles(
  store: Db,
  questionId: string,
): Promise<{
  itemId: string;
  checkId: string;
  headCommit: string | null;
  evidenceIds: string[];
} | null> {
  return store.run((q) => openVisualReviewFilesSteps(q, questionId));
}
