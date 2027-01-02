import { inArray } from "drizzle-orm";
import type { Work } from "../core";
import type { Q, Steps } from "./db";
import { storedRow } from "./stored-row";
import { workAt } from "./work-at";

/* Invariant: The life and the place of these works. Work that isn't there has no row. */
export function* worksSteps(q: Q, ids: readonly string[]): Steps<Map<string, Work>> {
  if (ids.length === 0) return new Map();
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id, state: workItem.state, at: workAt(q) })
      .from(workItem)
      .where(inArray(workItem.id, [...ids])),
  );
  return new Map(
    rows.map((row) => [
      row.id,
      { state: storedRow(workItem, row, row.id, ["state"]).state, at: row.at },
    ]),
  );
}
