import type { DecisionItem } from "../closeout-spec";
import {
  getEvidenceSteps,
  getWorkItemSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import type { EvidenceRef } from "../plugins";
import { acceptedVisualReviewsSteps, type StoredVisualReview } from "../questions";
import {
  approvable,
  askForVisualReviewSteps,
  carryVisualReviewSteps,
  planVisualReviewCarry,
  reviewable,
  visualReviewApprovalsSteps,
} from "./visual-review";

function* checkedEvidence(
  q: Q,
  itemId: string,
  checkId: string,
  head: string,
  refs: readonly EvidenceRef[],
): Steps<boolean> {
  if (!refs.length || new Set(refs.map((ref) => ref.id)).size !== refs.length) return false;
  for (const ref of refs) {
    const row = yield* getEvidenceSteps(q, ref.id);
    if (
      !row ||
      row.itemId !== itemId ||
      row.checkId !== checkId ||
      row.headCommit !== head ||
      row.sha256 !== ref.sha256 ||
      !row.mediaType.startsWith("image/")
    )
      return false;
  }
  return true;
}

const plainHash = (sha256: string) => sha256.toLowerCase().replace(/^sha256:/, "");

/* Invariant: The check itself settled which files count. Here each one must still be this work's own file with the same content. */
function* shownFilesStandSteps(q: Q, itemId: string, refs: readonly EvidenceRef[]): Steps<boolean> {
  for (const ref of refs) {
    const row = yield* getEvidenceSteps(q, ref.id);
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

export function* stageReviewApprovedSteps(
  q: Q,
  itemId: string,
  checkId: string,
  head: string,
  refs: readonly EvidenceRef[],
): Steps<boolean> {
  if (!(yield* checkedEvidence(q, itemId, checkId, head, refs))) return false;
  const approvals = yield* visualReviewApprovalsSteps(q, itemId, itemId);
  return approvals.some(
    (approval) =>
      approval.checkId === checkId &&
      approval.commit === head &&
      approval.evidenceIds.length === refs.length &&
      refs.every((ref) => approval.evidenceIds.includes(ref.id)),
  );
}

/* Invariant: A request stays open only while its check still asks the very same thing. Anything else would let a person approve what they weren't shown. */
export function reviewStillAsked(
  review: StoredVisualReview,
  checks: readonly DecisionItem[],
): boolean {
  const now = checks.find((check) => check.id === review.checkId)?.stage;
  if (review.approval)
    return now?.visualReview === true && now.approval?.digest === review.approval.digest;
  return !now?.approval;
}

/* Invariant: The stage receipt names the exact images; unrelated or old latest evidence cannot satisfy it. */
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
    const refs = check.stage.evidence;
    const ids = refs.map((ref) => ref.id);
    const { approval } = check.stage;
    if (approval) {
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
          evidenceIds: ids,
          approval,
          base,
          head,
          publicUrl,
          now,
        });
      });
      if (asked) return true;
      continue;
    }
    if (!(await store.run((q) => checkedEvidence(q, item.id, check.id, head, refs)))) continue;
    // Security: Carry only exact hashes; the original human decision must cover the identical picture.
    const plan = await planVisualReviewCarry(store, item.id, check.id, ids, undefined);
    const asked = await store.transaction(function* (q) {
      const current = yield* getWorkItemSteps(q, item.id);
      if (!reviewable(current) || current.currentRunId !== item.currentRunId) return false;
      if (!(yield* checkedEvidence(q, item.id, check.id, head, refs))) return false;
      if (yield* stageReviewApprovedSteps(q, item.id, check.id, head, refs)) return false;
      const carried = plan.carried.filter((entry) => ids.includes(entry.evidenceId));
      if (carried.length === ids.length) {
        yield* carryVisualReviewSteps(q, {
          item: current,
          sessionId,
          checkId: check.id,
          evidenceIds: ids,
          carried,
          head,
          now,
        });
        return false;
      }
      return yield* askForVisualReviewSteps(q, {
        item: current,
        runId: current.currentRunId,
        sessionId,
        checkId: check.id,
        evidenceIds: ids,
        carried,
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
