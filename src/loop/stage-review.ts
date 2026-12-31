import type { DecisionItem } from "../closeout-spec";
import {
  getKeptEvidenceSteps,
  getWorkItemSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { EvidenceRef } from "../plugins";
import { acceptedVisualReviewsSteps, type StoredVisualReview } from "../questions";
import { approvable, askForVisualReviewSteps } from "./visual-review";

const plainHash = (sha256: string) => sha256.toLowerCase().replace(/^sha256:/, "");

/* Invariant: The check itself settled which files count. Here each one must still be this work's own file with the same content. */
function* shownFilesStandSteps(q: Q, itemId: string, refs: readonly EvidenceRef[]): Steps<boolean> {
  for (const ref of refs) {
    const row = yield* getKeptEvidenceSteps(q, ref.id);
    if (row?.itemId !== itemId || plainHash(row.sha256) !== plainHash(ref.sha256)) return false;
  }
  return true;
}

export function* approvalGivenSteps(
  q: Q,
  itemId: string,
  checkId: string,
  head: string,
  digest: string,
): Steps<boolean> {
  return (yield* acceptedVisualReviewsSteps(q, itemId)).some(
    (review) =>
      review.checkId === checkId &&
      review.headCommit === head &&
      review.answeredBy !== null &&
      review.approval?.digest === digest,
  );
}

/* Invariant: A request stays open only while its check still asks the very same thing. Anything else would let a person approve what they weren't shown. */
export function reviewStillAsked(
  review: StoredVisualReview,
  checks: readonly DecisionItem[],
): boolean {
  const now = checks.find((check) => check.id === review.checkId)?.stage;
  return (
    review.approval !== null &&
    now?.visualReview === true &&
    now.approval?.digest === review.approval.digest
  );
}

/* Invariant: The check's saved result names the exact files; other or older ones can't stand in for them. */
export async function openStageReview(
  store: Db,
  input: {
    item: WorkItemRecord;
    checks: readonly DecisionItem[];
    sessionId: string;
    publicUrl: string;
    base: string;
    head: string;
    now: number;
  },
): Promise<boolean> {
  const { item, checks, sessionId, publicUrl, base, head, now } = input;
  for (const check of checks) {
    if (check.state !== "missing" || check.stage?.visualReview !== true) continue;
    const { evidence: refs, approval } = check.stage;
    if (!approval) continue;
    const asked = await store.transaction(function* (q) {
      const current = yield* getWorkItemSteps(q, item.id);
      if (!approvable(current) || current.currentRunId !== item.currentRunId) return false;
      if (!(yield* shownFilesStandSteps(q, item.id, refs))) return false;
      if (yield* approvalGivenSteps(q, item.id, check.id, head, approval.digest)) return false;
      return yield* askForVisualReviewSteps(q, {
        item: current,
        runId: current.currentRunId,
        sessionId,
        checkId: check.id,
        evidenceIds: refs.map((ref) => ref.id),
        approval,
        base,
        head,
        publicUrl,
        now,
      });
    });
    if (asked) return true;
  }
  return false;
}
