import type { WorkItemState } from "../core";
import { storedRow } from "./stored-row";
import { inArray } from "drizzle-orm";
import type { Q, Steps } from "./db";

export function* workItemStatesSteps(q: Q, ids: string[]): Steps<Map<string, WorkItemState>> {
  if (ids.length === 0) return new Map();
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id, state: workItem.state })
      .from(workItem)
      .where(inArray(workItem.id, ids)),
  );
  return new Map(rows.map((row) => [row.id, storedRow(workItem, row, row.id, ["state"]).state]));
}
