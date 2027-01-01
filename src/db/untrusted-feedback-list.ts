import { storedRow } from "./stored-row";
import { desc, inArray } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { UntrustedFeedback } from "./untrusted-feedback";

export function* listUntrustedFeedbackSteps(
  q: Q,
  itemIds: readonly string[],
  limit: number,
): Steps<UntrustedFeedback[]> {
  if (itemIds.length === 0) return [];
  const t = q.t.untrustedPullFeedback;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(t)
      .where(inArray(t.itemId, [...itemIds]))
      .orderBy(desc(t.createdAt), desc(t.id))
      .limit(limit),
  );
  return rows.map((stored) => {
    const { noticeClaimedAt: _, ...row } = storedRow(t, stored, stored.id);
    return row;
  });
}
