import { and, eq, inArray, ne } from "drizzle-orm";
import type { Q } from "./db";

/* Why: The mode columns are required. Paws only makes code changes, so it writes nothing else. */
export const CODE = "code";

/* Why: Paws saved questions, plans and files as work before it made only code changes. New work writes no row here. The finished ones stay readable and still release the work that waited for them. */
export function* savedWithoutCodeSteps(q: Q, itemIds: readonly string[]) {
  if (itemIds.length === 0) return new Set<string>();
  const { workItemTask: task } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: task.itemId })
      .from(task)
      .where(and(inArray(task.itemId, [...itemIds]), ne(task.mode, CODE))),
  );
  return new Set(rows.map((row) => row.itemId));
}

export function* queuedWithoutCodeSteps(q: Q) {
  const { workItemTask: task, workItem: item } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: item.id })
      .from(task)
      .innerJoin(item, eq(item.id, task.itemId))
      .where(and(ne(task.mode, CODE), eq(item.state, "queued"), eq(item.cancelRequested, 0))),
  );
  return rows.map((row) => row.id);
}
