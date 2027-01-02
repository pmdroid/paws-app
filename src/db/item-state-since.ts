import { sql } from "drizzle-orm";
import type { Q } from "./db";

/* Invariant: When the life of the work or its step changed last. */
export function itemStateSinceSql({ t: { workItem: i, workItemEvent: e } }: Q) {
  return sql<number | null>`(SELECT ${e.at} FROM ${e}
    WHERE ${e.itemId} = ${i}.${sql.identifier(i.id.name)} AND (${e.fromState} <> ${e.toState} OR ${e.fromStep} IS DISTINCT FROM ${e.toStep})
    ORDER BY ${e.version} DESC LIMIT 1)`.mapWith((value) =>
    value === null ? null : Number(value),
  );
}
