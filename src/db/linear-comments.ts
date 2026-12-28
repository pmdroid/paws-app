import { and, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export function* hasQueuedLinearCommentSteps(q: Q, itemId: string): Steps<boolean> {
  const { linearComment } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: linearComment.commentId })
      .from(linearComment)
      .where(and(eq(linearComment.itemId, itemId), eq(linearComment.state, "queued")))
      .limit(1),
  );
  return row !== undefined;
}
