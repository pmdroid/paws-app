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
import {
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
