import { sql } from "drizzle-orm";
import type { Q } from "./db";

export function itemStateSinceSql({ t: { workItem: i, workItemEvent: e } }: Q) {
  return sql<number | null>`(SELECT max(${e.at}) FROM ${e}
    WHERE ${e.itemId} = ${i.id} AND ${e.toState} = ${i.state} AND ${e.fromState} <> ${e.toState})`.mapWith(
    (value) => (value === null ? null : Number(value)),
  );
}
