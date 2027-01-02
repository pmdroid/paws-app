import { eq, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

type KeyColumns = {
  id: AnyPgColumn;
  pawsKey: AnyPgColumn;
  issueKey: AnyPgColumn;
  linearIdentifier: AnyPgColumn;
};

export function itemKeySql(table: KeyColumns) {
  return sql<string>`COALESCE(${table.issueKey}, ${table.linearIdentifier}, ${table.pawsKey}, ${table.id})`;
}

/* Invariant: Work whose issue was made for it goes by that issue, and its first key still opens it. */
export function itemGoesBy(table: KeyColumns, key: string): SQL {
  return or(eq(itemKeySql(table), key), eq(table.pawsKey, key))!;
}

export function pawsSessionIdOf(linearSessionId: string): string {
  return linearSessionId;
}
