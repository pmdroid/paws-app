import { inArray } from "drizzle-orm";
import type { Q, Steps } from "./db";

/** The state of each of these work items that exists. */
export function* workItemStatesSteps(q: Q, ids: string[]): Steps<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id, state: workItem.state })
      .from(workItem)
      .where(inArray(workItem.id, ids)),
  );
  return new Map(rows.map((row) => [row.id, row.state]));
}
