import { and, eq } from "drizzle-orm";
import type { Q } from "./db";

export function* pullDraftSteps(q: Q, itemId: string) {
  const t = q.t.itemPullRequest;
  return yield* q.one(
    q.orm
      .select({ pullNumber: t.pullNumber, draft: t.draft, readyMarkedAt: t.readyMarkedAt })
      .from(t)
      .where(eq(t.itemId, itemId)),
  );
}
export function* markedReadySteps(
  q: Q,
  itemId: string,
  number: number,
  now: number,
  converted = false,
) {
  const t = q.t.itemPullRequest;
  yield* q.exec(
    q.orm
      .update(t)
      .set({ readyMarkedAt: now, draft: converted ? 1 : 0 })
      .where(and(eq(t.itemId, itemId), eq(t.pullNumber, number))),
  );
}
