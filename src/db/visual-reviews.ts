import { LINEAR_PROVIDER, type RecordedApproval, type WorkBrief } from "../core";
import { and, asc, eq, inArray, isNull, ne, or, sql, type Column, type SQL } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import { jsonText } from "./json-text";
import { trackerLabel } from "./tracker-label";
import { getLinearConversationSourceSteps } from "./linear-session-url";

// Invariant: an answerer is stored as "paws:<workspace user id>" or as the issue tracker's user id.
function answeredByUser(user: Q["t"]["workspaceUser"], answeredBy: Column | string) {
  return or(eq(user.linearUserId, answeredBy), eq(sql`'paws:' || ${user.id}`, answeredBy));
}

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
  carried: VisualReviewCarriedFile[];
  approval: RecordedApproval | null;
};

export type VisualReviewCarriedFile = {
  evidenceId: string;
  fromEvidenceId: string;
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
        approval: jsonText(visualReview.approval) as SQL<string | null>,
      })
      .from(visualReview)
      .leftJoin(workspaceUser, answeredByUser(workspaceUser, visualReview.answeredBy))
      .where(and(inArray(visualReview.itemId, [...itemIds]), eq(visualReview.kind, "review")))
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
      approval: row.approval ? (JSON.parse(row.approval) as RecordedApproval) : null,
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
        .where(and(answeredByUser(workspaceUser, entry.approvedBy), ne(workspaceUser.name, ""))),
    );
    files.push({ ...entry, approvedBy: user?.name ?? entry.approvedBy });
  }
  return files;
}

type SourcedItem = {
  issue: { provider: string; url?: string } | null;
  brief?: WorkBrief | null;
  linearIssueId: string | null;
  linearIdentifier: string | null;
};
export type ItemSource = { label: string; url: string | null };

/* Security: An address that was saved with the work, never one that Paws puts together. */
export function savedSourceUrl(value: string | null | undefined): string | null {
  const url = value && URL.canParse(value) ? new URL(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

/* Why: The tracker this work came from and its page there. Null for work with no issue. */
export function itemSource(
  q: Pick<Q, "trackerLabels">,
  item: SourcedItem,
  saved?: string | null,
): ItemSource | null {
  const issue =
    item.issue ??
    (item.linearIssueId === null && item.linearIdentifier === null
      ? null
      : { provider: LINEAR_PROVIDER });
  if (issue === null) return null;
  const own = savedSourceUrl(item.issue?.url);
  const session = savedSourceUrl(saved);
  // Security: The session's address has to be at the site of the issue itself.
  const sameSite = session && (own === null || new URL(session).origin === new URL(own).origin);
  return {
    label: trackerLabel(q, { issue, brief: item.brief }) ?? "the tracker",
    url: sameSite ? session : own,
  };
}

export function* itemSourceSteps(q: Q, item: SourcedItem & { sessionKey: string | null }) {
  const saved =
    item.sessionKey === null ? null : yield* getLinearConversationSourceSteps(q, item.sessionKey);
  return itemSource(q, item, saved);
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
      // Why: Marks of the same millisecond keep id order: ids are ULIDs.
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

/* Why: Every open request, oldest first, or the one request with this ID whether it is open or not. */
export function* visualReviewAsksSteps(q: Q, questionId?: string) {
  const { linkAsk, question, visualReview } = q.t;
  const open = and(
    isNull(visualReview.outcome),
    isNull(linkAsk.closedAt),
    eq(question.status, "open"),
    isNull(question.cancelledAt),
  );
  const rows = yield* q.all(
    q.orm
      .select({
        questionId: visualReview.questionId,
        itemId: visualReview.itemId,
        title: linkAsk.title,
        answerers: jsonText(linkAsk.answerers),
        open: sql<boolean>`(${open})`,
      })
      .from(visualReview)
      .innerJoin(linkAsk, eq(linkAsk.questionId, visualReview.questionId))
      .innerJoin(question, eq(question.id, visualReview.questionId))
      .where(
        and(
          eq(visualReview.kind, "review"),
          questionId === undefined ? open : eq(visualReview.questionId, questionId),
        ),
      )
      .orderBy(asc(visualReview.createdAt), asc(visualReview.questionId)),
  );
  return rows.map((row) => ({ ...row, answerers: JSON.parse(row.answerers) as string[] }));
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
        approval: jsonText(visualReview.approval) as SQL<string | null>,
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
  const carried = new Set(
    (JSON.parse(row.carried ?? "[]") as { evidenceId: string }[]).map((entry) => entry.evidenceId),
  );
  return {
    itemId: row.itemId,
    checkId: row.checkId,
    headCommit: row.headCommit,
    evidenceIds: (JSON.parse(row.evidenceIds) as string[]).filter((id) => !carried.has(id)),
    approval: row.approval ? (JSON.parse(row.approval) as RecordedApproval) : null,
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
  approval: RecordedApproval | null;
} | null> {
  return store.run((q) => openVisualReviewFilesSteps(q, questionId));
}
