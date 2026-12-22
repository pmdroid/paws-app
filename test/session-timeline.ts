import { sessionTimelineSteps } from "../src/dashboard/src/live/session";
import { getWorkItem, type Db } from "../src/db";

/** The item's Paws session as the issue page shows it, and the question waiting on it. */
export async function sessionTimeline(db: Db, itemId: string) {
  const item = await getWorkItem(db, itemId);
  if (item === null) throw new Error(`no work item ${itemId}`);
  const page = await db.run((q) => sessionTimelineSteps(q, item));
  const open = page.questions.findLast((question) => question.status === "open");
  return { ...page, openQuestionId: open?.id ?? null };
}
